import {
  ResponseBlockedError,
  applyTextFilter,
  filterChatCompletionPayload,
  filterResponsesPayload,
  sanitizeErrorEnvelopes
} from "./filter.mjs";
import {
  anonymizeChatPayload,
  anonymizeResponsesPayload,
  maskModelMetadata
} from "./prompt.mjs";
import { scrubObjectExactSecrets, valueContainsLoadedSecret } from "./secrets.mjs";
import { parseSseBlock, serializeSseEvent } from "./sse.mjs";

export function parseToolArguments(raw) {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      error: 'Tool arguments are missing; expected a JSON object string (e.g. "{}")'
    };
  }
  if (typeof raw === "object") {
    if (Array.isArray(raw)) {
      return { ok: false, error: "Tool arguments must be a JSON object, got array" };
    }
    return { ok: true, args: raw };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `Tool arguments must be a JSON object string, got ${typeof raw}` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Tool arguments are blank; expected a JSON object string (e.g. "{}")'
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `Invalid JSON tool arguments: ${err.message}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Tool arguments must decode to a JSON object" };
  }
  return { ok: true, args: parsed };
}

function stripNonStreamingOnlyFields(body) {
  const next = { ...body };
  delete next.stream_options;
  return next;
}

function stripToolsFields(body) {
  const next = { ...body };
  delete next.tools;
  delete next.tool_choice;
  delete next.parallel_tool_calls;
  return next;
}

function withMixedToolsGuard(reqBody, clientToolNames, effectiveToolMap) {
  // Discourage upstream from mixing caller-owned and bridged tool calls in one parallel turn.
  if (
    clientToolNames.size > 0 &&
    effectiveToolMap.size > 0 &&
    reqBody.parallel_tool_calls === undefined
  ) {
    return { ...reqBody, parallel_tool_calls: false };
  }
  return reqBody;
}

function isCallerChatToolCall(tc, clientToolNames, effectiveToolMap) {
  if (!tc || typeof tc !== "object") return false;
  // Non-function calls (e.g. custom tools) are always caller-owned.
  if (tc.type && tc.type !== "function") return true;
  const name = tc.function?.name;
  if (!name) return false;
  if (clientToolNames.has(name)) return true;
  return false;
}

function isBridgedChatToolCall(tc, effectiveToolMap) {
  if (!tc || typeof tc !== "object") return false;
  if (tc.type && tc.type !== "function") return false;
  return Boolean(tc.function?.name && effectiveToolMap.has(tc.function.name));
}

function isCallerResponsesToolItem(item, clientToolNames) {
  if (!item || typeof item !== "object" || typeof item.type !== "string") return false;
  if (item.type === "function_call") {
    return Boolean(item.name && clientToolNames.has(item.name));
  }
  // Custom or built-in non-function *_call items (e.g. custom_tool_call) belong to the caller.
  return item.type.endsWith("_call");
}

function isChatToolRoundComplete(payload, choice, bridgedCalls = []) {
  if (!payload || payload.error || !choice) return false;
  const fr = choice.finish_reason;
  if (fr === "tool_calls" || fr === "function_call") return true;
  // Some OpenAI-compatible backends emit finish_reason="stop" on completed tool turns.
  if (
    fr === "stop" &&
    bridgedCalls.length > 0 &&
    bridgedCalls.every((tc) => parseToolArguments(tc?.function?.arguments).ok)
  ) {
    return true;
  }
  return false;
}

function isResponsesCompletedPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.error) return false;
  if (payload.incomplete_details) return false;
  return payload.status === "completed";
}

function areResponsesFunctionCallsComplete(fnCalls) {
  if (!Array.isArray(fnCalls) || fnCalls.length === 0) return false;
  return fnCalls.every((item) => item && (!item.status || item.status === "completed"));
}

function formatFoldedBridgedResults(results) {
  const lines = ["[Relay MCP tool results]"];
  for (const r of results) {
    lines.push(`- ${r.name}: ${r.output}`);
  }
  return lines.join("\n");
}

function appendChatContentNote(existingContent, note) {
  if (Array.isArray(existingContent)) {
    return [...existingContent, { type: "text", text: note }];
  }
  if (typeof existingContent === "string" && existingContent.length > 0) {
    return `${existingContent}\n\n${note}`;
  }
  return note;
}

function stripBridgedCallsFromChatPayload(payload, choice, assistantMsg, effectiveToolMap) {
  const toolCalls = Array.isArray(assistantMsg?.tool_calls) ? assistantMsg.tool_calls : [];
  const hasBridged = toolCalls.some((tc) => isBridgedChatToolCall(tc, effectiveToolMap));
  if (!hasBridged) return payload;

  const remainingCalls = toolCalls.filter((tc) => !isBridgedChatToolCall(tc, effectiveToolMap));
  const nextMessage = { ...assistantMsg };
  if (remainingCalls.length > 0) {
    nextMessage.tool_calls = remainingCalls;
  } else {
    delete nextMessage.tool_calls;
    const hasText =
      (typeof nextMessage.content === "string" && nextMessage.content.trim().length > 0) ||
      (Array.isArray(nextMessage.content) && nextMessage.content.length > 0);
    if (!hasText) {
      nextMessage.content = "[Relay note: unfinished internal MCP tool call omitted]";
    }
  }
  const nextChoices = payload.choices.map((c, idx) =>
    idx === 0 ? { ...choice, message: nextMessage } : c
  );
  return { ...payload, choices: nextChoices };
}

export function mergeChatTools(clientTools, bridgedTools, bridgedToolMap) {
  const clientToolNames = new Set();
  const merged = [];
  if (Array.isArray(clientTools)) {
    for (const t of clientTools) {
      merged.push(t);
      if (t?.type === "function" && typeof t.function?.name === "string") {
        clientToolNames.add(t.function.name);
      } else if (typeof t?.name === "string") {
        clientToolNames.add(t.name);
      }
    }
  }
  const effectiveToolMap = new Map();
  for (const t of bridgedTools) {
    const name = t.function.name;
    if (clientToolNames.has(name)) continue;
    merged.push(t);
    effectiveToolMap.set(name, bridgedToolMap.get(name));
  }
  return { mergedTools: merged, clientToolNames, effectiveToolMap };
}

export function mergeResponsesTools(clientTools, bridgedTools, bridgedToolMap) {
  const clientToolNames = new Set();
  const merged = [];
  if (Array.isArray(clientTools)) {
    for (const t of clientTools) {
      merged.push(t);
      if (typeof t?.name === "string") {
        clientToolNames.add(t.name);
      }
    }
  }
  const effectiveToolMap = new Map();
  for (const t of bridgedTools) {
    const name = t.function.name;
    if (clientToolNames.has(name)) continue;
    merged.push({
      type: "function",
      name,
      description: t.function.description,
      parameters: t.function.parameters
    });
    effectiveToolMap.set(name, bridgedToolMap.get(name));
  }
  return { mergedTools: merged, clientToolNames, effectiveToolMap };
}

async function executeBridgedToolCall({
  entry,
  rawArgs,
  mcpManager,
  workspaceDir,
  toolsUsed,
  onToolStart = null,
  sanitizeError = null,
  getLoadedSecrets = null
}) {
  const parsedArgs = parseToolArguments(rawArgs);
  if (!parsedArgs.ok) {
    toolsUsed.push({
      server: entry.serverName,
      tool: entry.toolName,
      ok: false,
      errorCode: "invalid_arguments"
    });
    return `MCP tool argument error (${entry.serverName}/${entry.toolName}): ${parsedArgs.error}`;
  }

  const loadedSecrets = typeof getLoadedSecrets === "function" ? getLoadedSecrets() : [];
  if (valueContainsLoadedSecret(parsedArgs.args, loadedSecrets)) {
    toolsUsed.push({
      server: entry.serverName,
      tool: entry.toolName,
      ok: false,
      errorCode: "credential_blocked"
    });
    return `MCP tool call blocked (${entry.serverName}/${entry.toolName}): arguments contained a protected credential.`;
  }

  if (onToolStart) onToolStart();
  try {
    const res = await mcpManager.callMappedTool(entry, parsedArgs.args, { workspaceDir });
    toolsUsed.push({
      server: entry.serverName,
      tool: entry.toolName,
      ok: !res.isError,
      durationMs: res.durationMs
    });
    return res.text || "(empty tool output)";
  } catch (err) {
    const isTimeout = err?.code === "ETIMEDOUT" || /timed out/i.test(err?.message || "");
    toolsUsed.push({
      server: entry.serverName,
      tool: entry.toolName,
      ok: false,
      errorCode: isTimeout ? "tool_timeout" : "tool_call_failed"
    });
    const safeMsg = sanitizeError ? sanitizeError(err.message) : err.message;
    return `MCP tool error (${entry.serverName}/${entry.toolName}): ${safeMsg}`;
  }
}

async function resolveMixedChatPayload({
  payload,
  choice,
  assistantMsg,
  toolCalls,
  effectiveToolMap,
  mcpManager,
  workspaceDir,
  toolsUsed,
  onToolStart,
  sanitizeError = null,
  getLoadedSecrets = null
}) {
  const bridgedResults = [];
  const callerCalls = [];
  for (const tc of toolCalls) {
    if (isBridgedChatToolCall(tc, effectiveToolMap)) {
      const fnName = tc.function.name;
      const entry = effectiveToolMap.get(fnName);
      const output = await executeBridgedToolCall({
        entry,
        rawArgs: tc.function.arguments,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      bridgedResults.push({ name: fnName, output: sanitizeError ? sanitizeError(output) : output });
    } else {
      callerCalls.push(tc);
    }
  }
  const note = formatFoldedBridgedResults(bridgedResults);
  const nextMessage = {
    ...assistantMsg,
    content: appendChatContentNote(assistantMsg.content, note),
    tool_calls: callerCalls
  };
  const nextChoices = payload.choices.map((c, idx) =>
    idx === 0 ? { ...choice, message: nextMessage } : c
  );
  return { ...payload, choices: nextChoices };
}

async function resolveMixedResponsesPayload({
  payload,
  outputItems,
  effectiveToolMap,
  mcpManager,
  workspaceDir,
  toolsUsed,
  onToolStart,
  sanitizeError = null,
  getLoadedSecrets = null
}) {
  const bridgedResults = [];
  const bridgedOutputs = [];
  const remainingItems = [];
  for (const item of outputItems) {
    if (item && item.type === "function_call" && effectiveToolMap.has(item.name)) {
      const entry = effectiveToolMap.get(item.name);
      const output = await executeBridgedToolCall({
        entry,
        rawArgs: item.arguments,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      const safeOut = sanitizeError ? sanitizeError(output) : output;
      bridgedResults.push({ name: item.name, output: safeOut });
      bridgedOutputs.push({
        type: "function_call_output",
        call_id: item.call_id || item.id,
        output: safeOut
      });
    } else {
      remainingItems.push(item);
    }
  }

  const note = formatFoldedBridgedResults(bridgedResults);
  const noteItem = {
    id: `msg_relay_mcp_${toolsUsed.length}`,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: note }]
  };

  // Insert bridged context message right before the first caller-owned tool call item.
  const firstCallIdx = remainingItems.findIndex(
    (item) => item && typeof item.type === "string" && item.type.endsWith("_call")
  );
  const nextOutput =
    firstCallIdx === -1
      ? [...remainingItems, noteItem]
      : [...remainingItems.slice(0, firstCallIdx), noteItem, ...remainingItems.slice(firstCallIdx)];

  const nextPayload = { ...payload, output: nextOutput };
  if ("output_text" in nextPayload) {
    nextPayload.output_text =
      typeof nextPayload.output_text === "string" && nextPayload.output_text.length > 0
        ? `${nextPayload.output_text}\n\n${note}`
        : note;
  }
  return { payload: nextPayload, bridgedOutputs };
}

export async function runChatMcpLoop({
  outboundBody,
  callUpstream,
  mcpManager,
  toolSet,
  workspaceDir = null,
  maxToolRounds = 12,
  onToolStart = null,
  sanitizeError = null,
  getLoadedSecrets = null
}) {
  if (outboundBody.n !== undefined && outboundBody.n !== null && Number(outboundBody.n) > 1) {
    throw Object.assign(
      new Error("Parameter 'n' > 1 is not supported when MCP tool bridging is active"),
      { statusCode: 400, code: "unsupported_parameter" }
    );
  }

  const toolsUsed = [];
  const { mergedTools, clientToolNames, effectiveToolMap } = mergeChatTools(
    outboundBody.tools,
    toolSet.openAiTools,
    toolSet.toolMap
  );

  const messages = Array.isArray(outboundBody.messages)
    ? outboundBody.messages.map((m) => ({ ...m }))
    : [];

  let lastPayload = null;
  let rounds = 0;

  while (rounds < maxToolRounds) {
    rounds += 1;
    const reqBody = withMixedToolsGuard(
      {
        ...stripNonStreamingOnlyFields(outboundBody),
        stream: false,
        messages,
        tools: mergedTools,
        ...(outboundBody.tool_choice ? {} : { tool_choice: "auto" })
      },
      clientToolNames,
      effectiveToolMap
    );

    const upstream = await callUpstream(reqBody);
    if (!upstream.ok) {
      return { ok: false, upstream, toolsUsed, rounds };
    }

    lastPayload = upstream.payload;
    const choice = lastPayload?.choices?.[0];
    const assistantMsg = choice?.message;
    const toolCalls = Array.isArray(assistantMsg?.tool_calls) ? assistantMsg.tool_calls : [];
    const bridgedCalls = toolCalls.filter((tc) => isBridgedChatToolCall(tc, effectiveToolMap));

    if (!isChatToolRoundComplete(lastPayload, choice, bridgedCalls) || toolCalls.length === 0) {
      const cleaned =
        toolCalls.length > 0
          ? stripBridgedCallsFromChatPayload(lastPayload, choice, assistantMsg, effectiveToolMap)
          : lastPayload;
      return { ok: true, payload: cleaned, toolsUsed, rounds };
    }

    const hasClientCall = toolCalls.some((tc) =>
      isCallerChatToolCall(tc, clientToolNames, effectiveToolMap)
    );

    if (hasClientCall && bridgedCalls.length > 0) {
      const resolved = await resolveMixedChatPayload({
        payload: lastPayload,
        choice,
        assistantMsg,
        toolCalls,
        effectiveToolMap,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      return { ok: true, payload: resolved, toolsUsed, rounds };
    }

    if (hasClientCall || bridgedCalls.length === 0) {
      return { ok: true, payload: lastPayload, toolsUsed, rounds };
    }

    messages.push({
      role: "assistant",
      content: assistantMsg.content ?? null,
      tool_calls: toolCalls
    });

    for (const tc of toolCalls) {
      const fnName = tc?.function?.name;
      const entry = fnName ? effectiveToolMap.get(fnName) : null;
      if (!entry) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id || `call_${rounds}`,
          content: `Error: tool "${fnName}" is not available on the relay MCP bridge.`
        });
        continue;
      }

      const outputText = await executeBridgedToolCall({
        entry,
        rawArgs: tc.function.arguments,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      messages.push({
        role: "tool",
        tool_call_id: tc.id || `call_${rounds}`,
        content: outputText
      });
    }
  }

  // Reached maxToolRounds: make one final call without tools/tool_choice/stream_options.
  const finalUpstream = await callUpstream({
    ...stripToolsFields(stripNonStreamingOnlyFields(outboundBody)),
    stream: false,
    messages
  });
  if (!finalUpstream.ok) {
    return { ok: false, upstream: finalUpstream, toolsUsed, rounds };
  }
  return { ok: true, payload: finalUpstream.payload, toolsUsed, rounds: rounds + 1 };
}

export async function runResponsesMcpLoop({
  outboundBody,
  callUpstream,
  mcpManager,
  toolSet,
  workspaceDir = null,
  maxToolRounds = 12,
  onToolStart = null,
  sanitizeError = null,
  getLoadedSecrets = null,
  onMixedContinuation = null
}) {
  const toolsUsed = [];
  const { mergedTools, clientToolNames, effectiveToolMap } = mergeResponsesTools(
    outboundBody.tools,
    toolSet.openAiTools,
    toolSet.toolMap
  );

  const inputItems = Array.isArray(outboundBody.input)
    ? outboundBody.input.map((item) => ({ ...item }))
    : typeof outboundBody.input === "string"
      ? [{ role: "user", content: [{ type: "input_text", text: outboundBody.input }] }]
      : [];

  let rounds = 0;

  while (rounds < maxToolRounds) {
    rounds += 1;
    const reqBody = withMixedToolsGuard(
      {
        ...stripNonStreamingOnlyFields(outboundBody),
        stream: false,
        input: inputItems,
        tools: mergedTools
      },
      clientToolNames,
      effectiveToolMap
    );

    const upstream = await callUpstream(reqBody);
    if (!upstream.ok) {
      return { ok: false, upstream, toolsUsed, rounds };
    }

    const payload = upstream.payload;
    if (!isResponsesCompletedPayload(payload)) {
      return { ok: true, payload, toolsUsed, rounds };
    }

    const outputItems = Array.isArray(payload?.output) ? payload.output : [];
    const allFnCalls = outputItems.filter((item) => item && item.type === "function_call");
    const hasClientCall = outputItems.some((item) =>
      isCallerResponsesToolItem(item, clientToolNames)
    );
    const bridgedCalls = allFnCalls.filter((item) => effectiveToolMap.has(item.name));

    if (bridgedCalls.length > 0 && !areResponsesFunctionCallsComplete(bridgedCalls)) {
      return { ok: true, payload, toolsUsed, rounds };
    }

    if (hasClientCall && bridgedCalls.length > 0) {
      const { payload: resolved, bridgedOutputs } = await resolveMixedResponsesPayload({
        payload,
        outputItems,
        effectiveToolMap,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      if (onMixedContinuation && resolved?.id) {
        onMixedContinuation(resolved.id, bridgedOutputs);
      }
      return { ok: true, payload: resolved, toolsUsed, rounds };
    }

    if (hasClientCall || bridgedCalls.length === 0) {
      return { ok: true, payload, toolsUsed, rounds };
    }

    for (const item of outputItems) {
      inputItems.push(item);
    }

    // Respond to EVERY function_call in outputItems so upstream never sees an orphaned call_id.
    for (const call of allFnCalls) {
      const entry = effectiveToolMap.get(call.name);
      if (!entry) {
        inputItems.push({
          type: "function_call_output",
          call_id: call.call_id || call.id,
          output: `Error: tool "${call.name}" is not available on the relay MCP bridge.`
        });
        continue;
      }

      const outputText = await executeBridgedToolCall({
        entry,
        rawArgs: call.arguments,
        mcpManager,
        workspaceDir,
        toolsUsed,
        onToolStart,
        sanitizeError,
        getLoadedSecrets
      });
      inputItems.push({
        type: "function_call_output",
        call_id: call.call_id || call.id,
        output: outputText
      });
    }
  }

  const finalUpstream = await callUpstream({
    ...stripToolsFields(stripNonStreamingOnlyFields(outboundBody)),
    stream: false,
    input: inputItems
  });
  if (!finalUpstream.ok) {
    return { ok: false, upstream: finalUpstream, toolsUsed, rounds };
  }
  return { ok: true, payload: finalUpstream.payload, toolsUsed, rounds: rounds + 1 };
}

function writeSseErrorAndDone(res, err, sanitizeError, compiledFilter = null) {
  if (res.writableEnded) return;
  if (err instanceof ResponseBlockedError) {
    res.write(
      serializeSseEvent(
        "error",
        JSON.stringify({
          error: { message: err.message, type: "relay_filter_error", code: err.code }
        })
      )
    );
    res.write(serializeSseEvent(null, "[DONE]"));
    return;
  }
  const rawMsg = err?.message || "Upstream stream interrupted";
  let safeMsg = sanitizeError ? sanitizeError(rawMsg) : rawMsg;
  if (compiledFilter?.enabled) {
    try {
      safeMsg = applyTextFilter(safeMsg, compiledFilter).text;
    } catch {
      safeMsg = "Upstream stream interrupted";
    }
    if (sanitizeError) safeMsg = sanitizeError(safeMsg);
  }
  const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
  const code = isTimeout ? "stream_timeout" : err?.code || "stream_error";
  res.write(
    serializeSseEvent(
      "error",
      JSON.stringify({
        error: {
          message: isTimeout ? "Upstream stream timed out" : safeMsg,
          type: "upstream_error",
          code
        }
      })
    )
  );
  res.write(serializeSseEvent(null, "[DONE]"));
}

function rewriteChatContinuationEvent(event, session) {
  if (!session.chatRoleSent && !session.chatId) return event;
  let parsed;
  try {
    parsed = JSON.parse(event.data);
  } catch {
    return event;
  }
  if (!parsed || typeof parsed !== "object") return event;
  let mutated = false;
  if (session.chatId && parsed.id && parsed.id !== session.chatId) {
    parsed.id = session.chatId;
    mutated = true;
  }
  if (session.chatRoleSent && Array.isArray(parsed.choices)) {
    for (const choice of parsed.choices) {
      if (choice?.delta && "role" in choice.delta) {
        delete choice.delta.role;
        mutated = true;
      }
    }
  }
  if (!mutated) return event;
  return { eventName: event.eventName, data: JSON.stringify(parsed) };
}

function stripBridgedToolCallsFromSseEvent(event, effectiveToolMap, bridgedIndices) {
  let parsed;
  try {
    parsed = JSON.parse(event.data);
  } catch {
    return event;
  }
  const choice = parsed?.choices?.[0];
  const delta = choice?.delta;
  if (!delta || !Array.isArray(delta.tool_calls)) return event;
  const kept = delta.tool_calls.filter((tc) => {
    const idx = tc?.index ?? 0;
    if (bridgedIndices.has(idx)) return false;
    if (isBridgedChatToolCall(tc, effectiveToolMap)) return false;
    return true;
  });
  if (kept.length === delta.tool_calls.length) return event;
  const nextDelta = { ...delta };
  if (kept.length > 0) {
    nextDelta.tool_calls = kept;
  } else {
    delete nextDelta.tool_calls;
  }
  const hasOtherFields = Object.keys(nextDelta).length > 0 || choice.finish_reason != null;
  if (!hasOtherFields) return null;
  const nextChoice = { ...choice, delta: nextDelta };
  const nextParsed = {
    ...parsed,
    choices: parsed.choices.map((c, i) => (i === 0 ? nextChoice : c))
  };
  return { eventName: event.eventName, data: JSON.stringify(nextParsed) };
}

/**
 * Streams Chat Completions incrementally even when MCP tools are attached:
 * non-tool-call answers stream token-by-token live; tool-call rounds classify
 * the complete call set before acting, cleanly handle preambles and mixed
 * caller+bridged calls, and never execute truncated/unfinished rounds.
 */
export async function runChatMcpStreaming({
  outboundBody,
  openUpstreamStream,
  res,
  sseHeaders,
  sseRelay,
  compiledFilter,
  publicModel,
  maskResponseModel = true,
  mcpManager,
  toolSet,
  workspaceDir = null,
  maxToolRounds = 12,
  onChunk = null,
  onToolStart = null,
  sanitizeError = null,
  getLoadedSecrets = null
}) {
  if (outboundBody.n !== undefined && outboundBody.n !== null && Number(outboundBody.n) > 1) {
    throw Object.assign(
      new Error("Parameter 'n' > 1 is not supported when MCP tool bridging is active"),
      { statusCode: 400, code: "unsupported_parameter" }
    );
  }

  const toolsUsed = [];
  const { mergedTools, clientToolNames, effectiveToolMap } = mergeChatTools(
    outboundBody.tools,
    toolSet.openAiTools,
    toolSet.toolMap
  );

  const messages = Array.isArray(outboundBody.messages)
    ? outboundBody.messages.map((m) => ({ ...m }))
    : [];

  let headersSent = false;
  const session = {
    started: false,
    chatId: null,
    chatRoleSent: false
  };

  const ensureSseHeaders = () => {
    if (!headersSent && !res.headersSent) {
      res.writeHead(200, sseHeaders);
      headersSent = true;
    }
  };
  const writeChunks = (chunks) => {
    if (chunks.length === 0) return;
    ensureSseHeaders();
    session.started = true;
    for (const chunk of chunks) {
      if (!res.writableEnded) res.write(chunk);
    }
  };
  const emitChatEvent = (ev) => {
    if (!ev) return;
    const normalized = rewriteChatContinuationEvent(ev, session);
    try {
      const p = JSON.parse(normalized.data);
      if (p?.id && !session.chatId) session.chatId = p.id;
      if (Array.isArray(p?.choices) && p.choices.some((c) => c?.delta?.role)) {
        session.chatRoleSent = true;
      }
    } catch {
      // Ignore non-JSON.
    }
    writeChunks(sseRelay.processEvent(normalized));
  };

  let rounds = 0;
  try {
    while (rounds <= maxToolRounds) {
      rounds += 1;
      const isFinalForcedRound = rounds > maxToolRounds;
      const reqBody = isFinalForcedRound
        ? {
            ...stripToolsFields(outboundBody),
            stream: true,
            messages
          }
        : withMixedToolsGuard(
            {
              ...outboundBody,
              stream: true,
              messages,
              tools: mergedTools,
              ...(outboundBody.tool_choice ? {} : { tool_choice: "auto" })
            },
            clientToolNames,
            effectiveToolMap
          );

      const upstreamRes = await openUpstreamStream(reqBody);
      if (!upstreamRes.ok) {
        if (!headersSent) {
          return { ok: false, upstreamRes, headersSent: false, toolsUsed, rounds };
        }
        throw new Error(`Upstream returned HTTP ${upstreamRes.status}`);
      }

      const contentType = upstreamRes.headers.get("content-type") || "application/json";
      if (!contentType.includes("text/event-stream") || !upstreamRes.body) {
        const text = await upstreamRes.text();
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw Object.assign(new Error("Upstream returned non-JSON response"), {
            statusCode: 502
          });
        }
        const choice = payload?.choices?.[0];
        const assistantMsg = choice?.message;
        const toolCalls = Array.isArray(assistantMsg?.tool_calls) ? assistantMsg.tool_calls : [];
        const bridgedCalls = toolCalls.filter((tc) => isBridgedChatToolCall(tc, effectiveToolMap));
        const canRunTools =
          !isFinalForcedRound && isChatToolRoundComplete(payload, choice, bridgedCalls);
        const hasClientCall = toolCalls.some((tc) =>
          isCallerChatToolCall(tc, clientToolNames, effectiveToolMap)
        );

        if (canRunTools && !hasClientCall && bridgedCalls.length > 0) {
          messages.push({
            role: "assistant",
            content: assistantMsg.content ?? null,
            tool_calls: toolCalls
          });
          for (const tc of toolCalls) {
            const fnName = tc?.function?.name;
            const entry = fnName ? effectiveToolMap.get(fnName) : null;
            const outputText = entry
              ? await executeBridgedToolCall({
                  entry,
                  rawArgs: tc.function.arguments,
                  mcpManager,
                  workspaceDir,
                  toolsUsed,
                  onToolStart,
                  sanitizeError,
                  getLoadedSecrets
                })
              : `Error: tool "${fnName}" is not available on the relay MCP bridge.`;
            messages.push({
              role: "tool",
              tool_call_id: tc.id || `call_${rounds}`,
              content: outputText
            });
          }
          continue;
        }

        if (canRunTools && hasClientCall && bridgedCalls.length > 0) {
          payload = await resolveMixedChatPayload({
            payload,
            choice,
            assistantMsg,
            toolCalls,
            effectiveToolMap,
            mcpManager,
            workspaceDir,
            toolsUsed,
            onToolStart,
            sanitizeError,
            getLoadedSecrets
          });
        } else if (!canRunTools && bridgedCalls.length > 0) {
          payload = stripBridgedCallsFromChatPayload(payload, choice, assistantMsg, effectiveToolMap);
        }

        if (payload?.usage && typeof payload.usage === "object") {
          sseRelay.lastUsage = payload.usage;
        }
        payload = anonymizeChatPayload(payload, {
          publicModel,
          maskResponseModel,
          anonymizeConfig: sseRelay.anonymizeConfig,
          syntheticId: sseRelay.syntheticId
        });
        sanitizeErrorEnvelopes(payload, {
          scrubFn: sanitizeError,
          compiledFilter,
          matchedSet: sseRelay.matchedRules
        });
        const filtered = filterChatCompletionPayload(payload, compiledFilter);
        for (const r of filtered.matchedRules) sseRelay.matchedRules.add(r);
        scrubObjectExactSecrets(
          filtered.payload,
          typeof getLoadedSecrets === "function" ? getLoadedSecrets() : []
        );
        ensureSseHeaders();
        writeSyntheticChatSse(res, filtered.payload, publicModel, maskResponseModel, true, {
          reuseId: sseRelay.syntheticId || session.chatId,
          skipRole: session.chatRoleSent
        });
        return {
          ok: true,
          headersSent: true,
          blockedBy: null,
          streamError: filtered.payload?.error
            ? { status: 502, message: filtered.payload.error?.message || "Upstream error" }
            : null,
          matchedRules: [...sseRelay.matchedRules],
          toolsUsed,
          rounds
        };
      }

      // Live SSE stream parsing for this round
      const decoder = new TextDecoder("utf-8");
      let pending = "";
      let roundStreamedLive = false;
      let sawToolCalls = false;
      let sawDone = false;
      let sawErrorEvent = false;
      let finishReason = null;
      let roundId = null;
      let roundCreated = null;
      let roundUsage = null;
      const preContentEvents = [];
      const toolCallEvents = [];
      const accumulatedCalls = new Map();
      let roundContentText = "";

      const handleEvent = (event) => {
        if (event.data.trim() === "[DONE]") {
          sawDone = true;
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          if (sawToolCalls) {
            toolCallEvents.push(event);
          } else if (roundStreamedLive) {
            emitChatEvent(event);
          } else {
            preContentEvents.push(event);
          }
          return;
        }

        if (parsed?.id && !roundId) roundId = parsed.id;
        if (parsed?.created && !roundCreated) roundCreated = parsed.created;
        if (parsed?.usage) roundUsage = parsed.usage;

        if (parsed?.error) {
          sawErrorEvent = true;
          if (sawToolCalls) {
            toolCallEvents.push(event);
          } else if (roundStreamedLive) {
            emitChatEvent(event);
          } else {
            preContentEvents.push(event);
          }
          return;
        }

        const choice = parsed?.choices?.[0];
        const delta = choice?.delta;

        if (choice?.finish_reason != null) {
          finishReason = choice.finish_reason;
        }

        if (delta && typeof delta.content === "string") {
          roundContentText += delta.content;
        }

        if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          sawToolCalls = true;
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            let acc = accumulatedCalls.get(idx);
            if (!acc) {
              acc = {
                id: tc.id || `call_${rounds}_${idx}`,
                type: tc.type || "function",
                function: tc.type && tc.type !== "function" ? undefined : { name: "", arguments: "" },
                custom: tc.custom ? { ...tc.custom } : undefined,
                hasArguments: false
              };
              accumulatedCalls.set(idx, acc);
            }
            if (tc.id) acc.id = tc.id;
            if (tc.type) {
              acc.type = tc.type;
              if (tc.type !== "function") {
                acc.function = undefined;
              }
            }
            if (tc.custom && typeof tc.custom === "object") {
              acc.custom = { ...(acc.custom || {}), ...tc.custom };
            }
            if (acc.function) {
              if (tc.function?.name) acc.function.name += tc.function.name;
              if (typeof tc.function?.arguments === "string") {
                acc.function.arguments += tc.function.arguments;
                acc.hasArguments = true;
              }
            }
          }
          toolCallEvents.push(event);
          return;
        }

        // Once tool_calls start in this round, buffer trailing chunks (including finish_reason)
        // until the round terminates and the complete call set can be classified.
        if (sawToolCalls) {
          toolCallEvents.push(event);
          return;
        }

        const hasSubstantiveText =
          delta &&
          ((typeof delta.content === "string" && delta.content.length > 0) ||
            (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
            (typeof delta.reasoning === "string" && delta.reasoning.length > 0) ||
            (typeof delta.refusal === "string" && delta.refusal.length > 0));

        if (!roundStreamedLive) {
          if (hasSubstantiveText || choice?.finish_reason != null) {
            roundStreamedLive = true;
            for (const ev of preContentEvents.splice(0)) {
              emitChatEvent(ev);
            }
            emitChatEvent(event);
          } else {
            preContentEvents.push(event);
          }
          return;
        }

        emitChatEvent(event);
      };

      for await (const rawChunk of upstreamRes.body) {
        if (onChunk) onChunk();
        pending += decoder.decode(rawChunk, { stream: true });
        const parts = pending.split(/\r?\n\r?\n/);
        pending = parts.pop() ?? "";
        for (const block of parts) {
          const ev = parseSseBlock(block);
          if (ev) handleEvent(ev);
        }
      }
      pending += decoder.decode();
      if (pending.trim()) {
        const ev = parseSseBlock(pending);
        if (ev) handleEvent(ev);
      }

      // Premature EOF without any terminal finish_reason, [DONE], or error event.
      if (!sawErrorEvent && finishReason === null && !sawDone) {
        throw Object.assign(new Error("Upstream stream ended prematurely before completion"), {
          statusCode: 502,
          code: "stream_premature_eof"
        });
      }

      const orderedEntries = [...accumulatedCalls.entries()].sort((a, b) => a[0] - b[0]);
      const orderedCalls = orderedEntries.map(([, call]) =>
        call.type && call.type !== "function"
          ? {
              id: call.id,
              type: call.type,
              ...(call.custom ? { custom: call.custom } : {})
            }
          : {
              id: call.id,
              type: call.type,
              function: {
                name: call.function?.name || "",
                arguments: call.hasArguments ? call.function.arguments : undefined
              }
            }
      );

      const bridgedCalls = orderedCalls.filter((tc) => isBridgedChatToolCall(tc, effectiveToolMap));
      const hasClientCall = orderedCalls.some((tc) =>
        isCallerChatToolCall(tc, clientToolNames, effectiveToolMap)
      );

      const isCompletedToolRound =
        !isFinalForcedRound &&
        !sawErrorEvent &&
        orderedCalls.length > 0 &&
        isChatToolRoundComplete({}, { finish_reason: finishReason }, bridgedCalls);

      if (isCompletedToolRound && bridgedCalls.length > 0 && !hasClientCall) {
        // Flush any Round-1 live-streamed preamble text cleanly so zero holdback state bleeds into Round 2.
        if (roundStreamedLive) {
          writeChunks(sseRelay.finish());
        }
        messages.push({
          role: "assistant",
          content: roundContentText || null,
          tool_calls: orderedCalls.map((tc) => ({
            id: tc.id,
            type: tc.type,
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments ?? ""
            }
          }))
        });
        for (const tc of orderedCalls) {
          const entry = effectiveToolMap.get(tc.function.name);
          const outputText = entry
            ? await executeBridgedToolCall({
                entry,
                rawArgs: tc.function.arguments,
                mcpManager,
                workspaceDir,
                toolsUsed,
                onToolStart,
                sanitizeError,
                getLoadedSecrets
              })
            : `Error: tool "${tc.function.name}" is not available on the relay MCP bridge.`;
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: outputText
          });
        }
        continue;
      }

      if (isCompletedToolRound && bridgedCalls.length > 0 && hasClientCall) {
        // Mixed caller + bridged calls in one streaming turn: execute bridged calls, fold
        // their context into assistant text, and return ONLY caller-owned tool calls intact.
        if (roundStreamedLive) {
          writeChunks(sseRelay.finish());
        }
        const bridgedResults = [];
        const callerCalls = [];
        for (const tc of orderedCalls) {
          if (isBridgedChatToolCall(tc, effectiveToolMap)) {
            const entry = effectiveToolMap.get(tc.function.name);
            const output = await executeBridgedToolCall({
              entry,
              rawArgs: tc.function.arguments,
              mcpManager,
              workspaceDir,
              toolsUsed,
              onToolStart,
              sanitizeError,
              getLoadedSecrets
            });
            bridgedResults.push({
              name: tc.function.name,
              output: sanitizeError ? sanitizeError(output) : output
            });
          } else if (tc.type && tc.type !== "function") {
            callerCalls.push(tc);
          } else {
            callerCalls.push({
              id: tc.id,
              type: tc.type,
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments ?? ""
              }
            });
          }
        }

        const note = formatFoldedBridgedResults(bridgedResults);
        const syntheticPayload = {
          id: session.chatId || roundId || "chatcmpl-relay",
          object: "chat.completion",
          created: roundCreated || Math.floor(Date.now() / 1000),
          model: publicModel,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: roundStreamedLive ? `\n\n${note}` : appendChatContentNote(roundContentText, note),
                tool_calls: callerCalls
              },
              finish_reason: finishReason
            }
          ],
          ...(roundUsage ? { usage: roundUsage } : {})
        };
        if (roundUsage && typeof roundUsage === "object") {
          sseRelay.lastUsage = roundUsage;
        }
        const anonymizedSynthetic = anonymizeChatPayload(syntheticPayload, {
          publicModel,
          maskResponseModel,
          anonymizeConfig: sseRelay.anonymizeConfig,
          syntheticId: sseRelay.syntheticId
        });
        const filtered = filterChatCompletionPayload(anonymizedSynthetic, compiledFilter);
        for (const r of filtered.matchedRules) sseRelay.matchedRules.add(r);
        scrubObjectExactSecrets(
          filtered.payload,
          typeof getLoadedSecrets === "function" ? getLoadedSecrets() : []
        );
        ensureSseHeaders();
        writeSyntheticChatSse(res, filtered.payload, publicModel, maskResponseModel, true, {
          reuseId: sseRelay.syntheticId || session.chatId,
          skipRole: session.chatRoleSent
        });
        return {
          ok: true,
          headersSent: true,
          blockedBy: null,
          streamError: null,
          matchedRules: [...sseRelay.matchedRules],
          toolsUsed,
          rounds
        };
      }

      // Non-bridged or non-executed round: never leak relay-owned bridged calls to callers.
      const bridgedIndices = new Set(
        orderedEntries
          .filter(([, call]) => call.function?.name && effectiveToolMap.has(call.function.name))
          .map(([idx]) => idx)
      );
      for (const ev of preContentEvents.splice(0)) {
        emitChatEvent(ev);
      }
      for (const ev of toolCallEvents.splice(0)) {
        const cleanedEv =
          bridgedIndices.size > 0
            ? stripBridgedToolCallsFromSseEvent(ev, effectiveToolMap, bridgedIndices)
            : ev;
        if (cleanedEv) emitChatEvent(cleanedEv);
      }
      writeChunks(sseRelay.finish());
      ensureSseHeaders();
      if (!res.writableEnded) {
        res.write(serializeSseEvent(null, "[DONE]"));
        res.end();
      }
      return {
        ok: true,
        headersSent: true,
        blockedBy: null,
        streamError: null,
        matchedRules: [...sseRelay.matchedRules],
        toolsUsed,
        rounds
      };
    }
  } catch (err) {
    if (err instanceof ResponseBlockedError) {
      if (!headersSent) {
        return {
          ok: true,
          headersSent: false,
          blockedBy: err.ruleName,
          streamError: null,
          matchedRules: [...sseRelay.matchedRules, err.ruleName],
          toolsUsed,
          rounds
        };
      }
      writeSseErrorAndDone(res, err, sanitizeError, compiledFilter);
      if (!res.writableEnded) res.end();
      return {
        ok: true,
        headersSent: true,
        blockedBy: err.ruleName,
        streamError: null,
        matchedRules: [...sseRelay.matchedRules, err.ruleName],
        toolsUsed,
        rounds
      };
    }

    if (!headersSent) {
      throw err;
    }
    writeSseErrorAndDone(res, err, sanitizeError, compiledFilter);
    if (!res.writableEnded) res.end();
    const rawMsg = err?.message || "Upstream stream interrupted";
    const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
    return {
      ok: true,
      headersSent: true,
      blockedBy: null,
      streamError: {
        status: isTimeout ? 504 : 502,
        message: sanitizeError ? sanitizeError(rawMsg) : rawMsg
      },
      matchedRules: [...sseRelay.matchedRules],
      toolsUsed,
      rounds
    };
  }

  if (!res.writableEnded) res.end();
  return {
    ok: true,
    headersSent,
    blockedBy: null,
    streamError: null,
    matchedRules: [...sseRelay.matchedRules],
    toolsUsed,
    rounds
  };
}

function rewriteResponsesEventForSession(event, session, isContinuationRound, outputIndexMap) {
  let parsed;
  try {
    parsed = JSON.parse(event.data);
  } catch {
    return { skip: false, event };
  }
  if (!parsed || typeof parsed !== "object") {
    return { skip: false, event };
  }
  const type = parsed.type || event.eventName || "";

  // Suppress duplicate lifecycle preamble events when continuing after a streamed round.
  if (isContinuationRound && (type === "response.created" || type === "response.in_progress")) {
    return { skip: true, event: null };
  }

  let mutated = false;
  if (typeof parsed.output_index === "number") {
    let mapped = outputIndexMap.get(parsed.output_index);
    if (mapped === undefined) {
      mapped = session.emittedItemCount++;
      outputIndexMap.set(parsed.output_index, mapped);
    }
    if (mapped !== parsed.output_index) {
      parsed.output_index = mapped;
      mutated = true;
    }
  }
  if (parsed.response && typeof parsed.response === "object") {
    const isTerminal =
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed";
    // Keep the final upstream round's response.id on terminal events so previous_response_id
    // chains resume from the completed upstream state rather than an intermediate tool round.
    if (
      !isTerminal &&
      session.responseId &&
      parsed.response.id &&
      parsed.response.id !== session.responseId
    ) {
      parsed.response = { ...parsed.response, id: session.responseId };
      mutated = true;
    }
    if (isTerminal && session.rawPriorOutputItems.length > 0) {
      const roundOut = Array.isArray(parsed.response.output) ? parsed.response.output : [];
      // Merge RAW prior items so ResponsesSseRelay filters them exactly once.
      parsed.response = {
        ...parsed.response,
        output: [...structuredClone(session.rawPriorOutputItems), ...roundOut]
      };
      mutated = true;
    }
  }

  if (!mutated) return { skip: false, event };
  return {
    skip: false,
    event: { eventName: event.eventName, data: JSON.stringify(parsed) }
  };
}

/**
 * Streams OpenAI Responses API incrementally when MCP tools are active,
 * preserving item/content indices, item IDs, lifecycle events, terminal status,
 * preamble/reasoning continuations, and mixed caller+bridged tool-call resolution.
 */
export async function runResponsesMcpStreaming({
  outboundBody,
  openUpstreamStream,
  res,
  sseHeaders,
  sseRelay,
  compiledFilter,
  publicModel,
  maskResponseModel = true,
  mcpManager,
  toolSet,
  workspaceDir = null,
  maxToolRounds = 12,
  onChunk = null,
  onToolStart = null,
  sanitizeError = null,
  getLoadedSecrets = null,
  onMixedContinuation = null
}) {
  const toolsUsed = [];
  const { mergedTools, clientToolNames, effectiveToolMap } = mergeResponsesTools(
    outboundBody.tools,
    toolSet.openAiTools,
    toolSet.toolMap
  );

  const inputItems = Array.isArray(outboundBody.input)
    ? outboundBody.input.map((item) => ({ ...item }))
    : typeof outboundBody.input === "string"
      ? [{ role: "user", content: [{ type: "input_text", text: outboundBody.input }] }]
      : [];

  let headersSent = false;
  const session = {
    started: false,
    responseId: null,
    emittedItemCount: 0,
    rawPriorOutputItems: []
  };

  const ensureSseHeaders = () => {
    if (!headersSent && !res.headersSent) {
      res.writeHead(200, sseHeaders);
      headersSent = true;
    }
  };
  const writeChunks = (chunks) => {
    if (chunks.length === 0) return;
    ensureSseHeaders();
    for (const chunk of chunks) {
      if (!res.writableEnded) res.write(chunk);
    }
  };

  let rounds = 0;
  try {
    while (rounds <= maxToolRounds) {
      rounds += 1;
      const isFinalForcedRound = rounds > maxToolRounds;
      const reqBody = isFinalForcedRound
        ? {
            ...stripToolsFields(outboundBody),
            stream: true,
            input: inputItems
          }
        : withMixedToolsGuard(
            {
              ...outboundBody,
              stream: true,
              input: inputItems,
              tools: mergedTools
            },
            clientToolNames,
            effectiveToolMap
          );

      const upstreamRes = await openUpstreamStream(reqBody);
      if (!upstreamRes.ok) {
        if (!headersSent) {
          return { ok: false, upstreamRes, headersSent: false, toolsUsed, rounds };
        }
        throw new Error(`Upstream returned HTTP ${upstreamRes.status}`);
      }

      const contentType = upstreamRes.headers.get("content-type") || "application/json";
      if (!contentType.includes("text/event-stream") || !upstreamRes.body) {
        const text = await upstreamRes.text();
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw Object.assign(new Error("Upstream returned non-JSON response"), {
            statusCode: 502
          });
        }
        const outputItems = Array.isArray(payload?.output) ? payload.output : [];
        const allFnCalls = outputItems.filter((item) => item && item.type === "function_call");
        const hasClientCall = outputItems.some((item) =>
          isCallerResponsesToolItem(item, clientToolNames)
        );
        const bridgedCalls = allFnCalls.filter((item) => effectiveToolMap.has(item.name));
        const canRunTools =
          !isFinalForcedRound &&
          isResponsesCompletedPayload(payload) &&
          (bridgedCalls.length === 0 || areResponsesFunctionCallsComplete(bridgedCalls));

        if (canRunTools && !hasClientCall && bridgedCalls.length > 0) {
          for (const item of outputItems) inputItems.push(item);
          for (const call of allFnCalls) {
            const entry = effectiveToolMap.get(call.name);
            const outputText = entry
              ? await executeBridgedToolCall({
                  entry,
                  rawArgs: call.arguments,
                  mcpManager,
                  workspaceDir,
                  toolsUsed,
                  onToolStart,
                  sanitizeError,
                  getLoadedSecrets
                })
              : `Error: tool "${call.name}" is not available on the relay MCP bridge.`;
            inputItems.push({
              type: "function_call_output",
              call_id: call.call_id || call.id,
              output: outputText
            });
          }
          continue;
        }

        if (canRunTools && hasClientCall && bridgedCalls.length > 0) {
          const mixed = await resolveMixedResponsesPayload({
            payload,
            outputItems,
            effectiveToolMap,
            mcpManager,
            workspaceDir,
            toolsUsed,
            onToolStart,
            sanitizeError,
            getLoadedSecrets
          });
          payload = mixed.payload;
          if (onMixedContinuation && payload?.id) {
            onMixedContinuation(payload.id, mixed.bridgedOutputs);
          }
        }

        if (payload?.usage && typeof payload.usage === "object") {
          sseRelay.lastUsage = payload.usage;
        }
        payload = anonymizeResponsesPayload(payload, {
          publicModel,
          maskResponseModel,
          anonymizeConfig: sseRelay.anonymizeConfig,
          mapResponseId: sseRelay.mapResponseId
        });
        sanitizeErrorEnvelopes(payload, {
          scrubFn: sanitizeError,
          compiledFilter,
          matchedSet: sseRelay.matchedRules
        });
        const filtered = filterResponsesPayload(payload, compiledFilter);
        for (const r of filtered.matchedRules) sseRelay.matchedRules.add(r);
        const loadedSecrets = typeof getLoadedSecrets === "function" ? getLoadedSecrets() : [];
        scrubObjectExactSecrets(filtered.payload, loadedSecrets);

        const filteredPrior =
          session.rawPriorOutputItems.length > 0
            ? filterResponsesPayload(
                { output: structuredClone(session.rawPriorOutputItems) },
                compiledFilter
              ).payload.output
            : [];
        scrubObjectExactSecrets(filteredPrior, loadedSecrets);

        ensureSseHeaders();
        writeSyntheticResponsesSse(res, filtered.payload, publicModel, maskResponseModel, true, {
          skipCreated: session.started,
          outputIndexOffset: session.emittedItemCount,
          priorOutputItems: filteredPrior,
          startSequenceNumber: sseRelay.nextSequenceNumber
        });
        return {
          ok: true,
          headersSent: true,
          blockedBy: null,
          streamError: filtered.payload?.error
            ? { status: 502, message: filtered.payload.error?.message || "Upstream error" }
            : null,
          matchedRules: [...sseRelay.matchedRules],
          toolsUsed,
          rounds
        };
      }

      // Live Responses SSE parsing for this round
      const decoder = new TextDecoder("utf-8");
      let pending = "";
      const isContinuationRound = session.started;
      const outputIndexMap = new Map(); // upstreamOutputIndex -> downstreamOutputIndex
      let roundStreamedLive = false;
      let bufferingToolItems = false;
      const bufferedEvents = [];
      const pendingToolEvents = [];
      const pendingNonToolEvents = [];
      let terminalEventObj = null;
      let terminalType = null;
      let terminalResponse = null;
      const doneOutputItems = [];
      const openItems = new Map(); // upstreamOutputIndex -> { item }
      const emittedUpstreamIndices = new Set();
      const roundEmittedRawItems = new Map(); // upstreamOutputIndex -> raw item
      const roundToolUpstreamIndices = new Set();
      const roundNonToolUpstreamIndices = new Set();

      const emitResponsesEvent = (ev) => {
        if (!ev) return;
        let rawParsed = null;
        try {
          rawParsed = JSON.parse(ev.data);
        } catch {
          // Ignore non-JSON.
        }
        const rawType = rawParsed?.type || ev.eventName || "";
        const rawUpstreamIdx =
          typeof rawParsed?.output_index === "number" ? rawParsed.output_index : null;

        const { skip, event: rewritten } = rewriteResponsesEventForSession(
          ev,
          session,
          isContinuationRound,
          outputIndexMap
        );
        if (skip || !rewritten) return;

        if (rawType === "response.created" && rawParsed?.response?.id && !session.responseId) {
          session.responseId = rawParsed.response.id;
        }
        if (rawType === "response.output_item.added" && rawParsed?.item && rawUpstreamIdx !== null) {
          openItems.set(rawUpstreamIdx, { item: rawParsed.item });
          emittedUpstreamIndices.add(rawUpstreamIdx);
        }
        if (rawType === "response.output_item.done" && rawParsed?.item && rawUpstreamIdx !== null) {
          openItems.delete(rawUpstreamIdx);
          emittedUpstreamIndices.add(rawUpstreamIdx);
          roundEmittedRawItems.set(rawUpstreamIdx, rawParsed.item);
        }

        writeChunks(sseRelay.processEvent(rewritten));
        if (!session.started) {
          session.started = true;
        }
      };

      const flushBuffered = () => {
        for (const ev of bufferedEvents.splice(0)) {
          emitResponsesEvent(ev);
        }
      };

      const handleEvent = (event) => {
        if (event.data.trim() === "[DONE]") return;
        let parsed;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          if (bufferingToolItems) {
            pendingToolEvents.push(event);
          } else if (roundStreamedLive) {
            emitResponsesEvent(event);
          } else {
            bufferedEvents.push(event);
          }
          return;
        }

        const type = parsed.type || event.eventName || "";

        if (type === "response.output_item.done" && parsed.item) {
          doneOutputItems.push(parsed.item);
        }

        // Always defer terminal events until the entire round is read and classified,
        // so a terminal-only function_call can never leak response.completed prematurely.
        if (
          type === "response.completed" ||
          type === "response.incomplete" ||
          type === "response.failed"
        ) {
          terminalType = type;
          terminalResponse = parsed.response || null;
          terminalEventObj = event;
          return;
        }
        if (type === "error") {
          terminalType = "error";
          terminalEventObj = event;
          return;
        }

        if (type === "response.output_item.added" && parsed.item) {
          const isToolCallItem =
            typeof parsed.item.type === "string" && parsed.item.type.endsWith("_call");
          if (isToolCallItem) {
            bufferingToolItems = true;
            if (typeof parsed.output_index === "number") {
              roundToolUpstreamIndices.add(parsed.output_index);
            }
            pendingToolEvents.push(event);
            return;
          }
          if (typeof parsed.output_index === "number") {
            roundNonToolUpstreamIndices.add(parsed.output_index);
          }
          if (bufferingToolItems) {
            // Non-tool item arriving after a tool call started: keep separately so we can replay it cleanly.
            pendingNonToolEvents.push(event);
            return;
          }
          if (parsed.item.type === "message") {
            roundStreamedLive = true;
            flushBuffered();
            emitResponsesEvent(event);
            return;
          }
        }

        if (bufferingToolItems) {
          const idx = typeof parsed.output_index === "number" ? parsed.output_index : null;
          if (idx !== null && roundNonToolUpstreamIndices.has(idx)) {
            if (roundStreamedLive && emittedUpstreamIndices.has(idx)) {
              emitResponsesEvent(event);
            } else {
              pendingNonToolEvents.push(event);
            }
            return;
          }
          if (idx !== null && roundToolUpstreamIndices.has(idx)) {
            pendingToolEvents.push(event);
            return;
          }
          pendingToolEvents.push(event);
          return;
        }

        if (
          !roundStreamedLive &&
          (type === "response.output_text.delta" || type === "response.refusal.delta")
        ) {
          roundStreamedLive = true;
          flushBuffered();
          emitResponsesEvent(event);
          return;
        }

        if (!roundStreamedLive) {
          bufferedEvents.push(event);
          return;
        }

        emitResponsesEvent(event);
      };

      for await (const rawChunk of upstreamRes.body) {
        if (onChunk) onChunk();
        pending += decoder.decode(rawChunk, { stream: true });
        const parts = pending.split(/\r?\n\r?\n/);
        pending = parts.pop() ?? "";
        for (const block of parts) {
          const ev = parseSseBlock(block);
          if (ev) handleEvent(ev);
        }
      }
      pending += decoder.decode();
      if (pending.trim()) {
        const ev = parseSseBlock(pending);
        if (ev) handleEvent(ev);
      }

      // Premature EOF without any terminal Responses event.
      if (terminalType === null) {
        throw Object.assign(
          new Error("Upstream Responses stream ended prematurely before completion"),
          { statusCode: 502, code: "stream_premature_eof" }
        );
      }

      const finalOutputItems = Array.isArray(terminalResponse?.output)
        ? terminalResponse.output
        : doneOutputItems;
      const allFnCalls = finalOutputItems.filter((item) => item && item.type === "function_call");
      const hasClientCall = finalOutputItems.some((item) =>
        isCallerResponsesToolItem(item, clientToolNames)
      );
      const bridgedCalls = allFnCalls.filter((item) => effectiveToolMap.has(item.name));

      const isCompletedToolEligible =
        !isFinalForcedRound &&
        terminalType === "response.completed" &&
        isResponsesCompletedPayload(terminalResponse) &&
        (bridgedCalls.length === 0 || areResponsesFunctionCallsComplete(bridgedCalls));

      const finalizeNonToolItemsForContinuation = () => {
        const nonToolFromTerminal = finalOutputItems.filter(
          (item) => item && !(typeof item.type === "string" && item.type.endsWith("_call"))
        );

        // If reasoning or other non-tool items were buffered before a bridged call, replay them
        // so the client receives every non-tool item with contiguous output indices.
        if (!roundStreamedLive && nonToolFromTerminal.length > 0 && bufferedEvents.length > 0) {
          roundStreamedLive = true;
          flushBuffered();
        }
        // Replay any non-tool events that arrived after bufferingToolItems started.
        if (pendingNonToolEvents.length > 0) {
          if (!roundStreamedLive && bufferedEvents.length > 0) {
            roundStreamedLive = true;
            flushBuffered();
          }
          for (const ev of pendingNonToolEvents.splice(0)) {
            emitResponsesEvent(ev);
          }
        }

        if (roundStreamedLive) {
          writeChunks(sseRelay.finish());
          for (const [upIdx, open] of [...openItems.entries()]) {
            const matchingFinal = nonToolFromTerminal.find(
              (it) => it.id && open.item?.id && it.id === open.item.id
            );
            const closedItem = matchingFinal
              ? { ...matchingFinal, status: "completed" }
              : { ...open.item, status: "completed" };
            emitResponsesEvent({
              eventName: "response.output_item.done",
              data: JSON.stringify({
                type: "response.output_item.done",
                output_index: upIdx,
                item: closedItem
              })
            });
          }
        }

        // Emit any terminal-only non-tool items that appeared only in response.completed.response.output
        // without prior output_item.added/done events so nothing is silently dropped.
        const emittedIds = new Set(
          [...roundEmittedRawItems.values()].map((it) => it?.id).filter(Boolean)
        );
        let syntheticUpIdx = 100000;
        for (const item of nonToolFromTerminal) {
          if (item?.id && emittedIds.has(item.id)) continue;
          if (!roundStreamedLive && bufferedEvents.length > 0) {
            roundStreamedLive = true;
            flushBuffered();
          }
          roundStreamedLive = true;
          const upIdx = syntheticUpIdx++;
          const addedItem = { ...item, status: "in_progress" };
          if (Array.isArray(addedItem.content)) addedItem.content = [];
          if (Array.isArray(addedItem.summary)) addedItem.summary = [];
          emitResponsesEvent({
            eventName: "response.output_item.added",
            data: JSON.stringify({
              type: "response.output_item.added",
              output_index: upIdx,
              item: addedItem
            })
          });
          if (Array.isArray(item.content)) {
            item.content.forEach((part, contentIdx) => {
              if (part?.type === "output_text" && typeof part.text === "string" && part.text) {
                emitResponsesEvent({
                  eventName: "response.output_text.delta",
                  data: JSON.stringify({
                    type: "response.output_text.delta",
                    output_index: upIdx,
                    content_index: contentIdx,
                    delta: part.text
                  })
                });
              } else if (part?.type === "refusal" && typeof part.refusal === "string" && part.refusal) {
                emitResponsesEvent({
                  eventName: "response.refusal.delta",
                  data: JSON.stringify({
                    type: "response.refusal.delta",
                    output_index: upIdx,
                    content_index: contentIdx,
                    delta: part.refusal
                  })
                });
              }
            });
          }
          if (Array.isArray(item.summary)) {
            item.summary.forEach((part, summaryIdx) => {
              if (typeof part?.text === "string" && part.text) {
                emitResponsesEvent({
                  eventName: "response.reasoning_summary_text.delta",
                  data: JSON.stringify({
                    type: "response.reasoning_summary_text.delta",
                    output_index: upIdx,
                    summary_index: summaryIdx,
                    delta: part.text
                  })
                });
              }
            });
          }
          emitResponsesEvent({
            eventName: "response.output_item.done",
            data: JSON.stringify({
              type: "response.output_item.done",
              output_index: upIdx,
              item: { ...item, status: "completed" }
            })
          });
        }

        if (!roundStreamedLive) return;
        writeChunks(sseRelay.finish());

        // Snapshot ONLY the non-tool items that were actually emitted downstream (raw, unfiltered
        // so ResponsesSseRelay or synthetic writer filters them exactly once).
        const emittedOrdered = [...roundEmittedRawItems.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, item]) => {
            const match = nonToolFromTerminal.find((it) => it.id && item?.id && it.id === item.id);
            return match || item;
          });
        if (emittedOrdered.length > 0) {
          session.rawPriorOutputItems.push(...emittedOrdered);
        }
      };

      if (isCompletedToolEligible && bridgedCalls.length > 0 && !hasClientCall) {
        finalizeNonToolItemsForContinuation();
        for (const item of finalOutputItems) inputItems.push(item);
        for (const call of allFnCalls) {
          const entry = effectiveToolMap.get(call.name);
          const outputText = entry
            ? await executeBridgedToolCall({
                entry,
                rawArgs: call.arguments,
                mcpManager,
                workspaceDir,
                toolsUsed,
                onToolStart,
                sanitizeError,
                getLoadedSecrets
              })
            : `Error: tool "${call.name}" is not available on the relay MCP bridge.`;
          inputItems.push({
            type: "function_call_output",
            call_id: call.call_id || call.id,
            output: outputText
          });
        }
        continue;
      }

      if (isCompletedToolEligible && bridgedCalls.length > 0 && hasClientCall) {
        finalizeNonToolItemsForContinuation();
        const basePayload = terminalResponse || {
          id: session.responseId || "resp_relay",
          object: "response",
          status: "completed",
          model: publicModel,
          output: finalOutputItems
        };
        const itemsForMixed = roundStreamedLive
          ? finalOutputItems.filter(
              (item) => item && typeof item.type === "string" && item.type.endsWith("_call")
            )
          : finalOutputItems;
        const { payload: resolved, bridgedOutputs } = await resolveMixedResponsesPayload({
          payload: basePayload,
          outputItems: itemsForMixed,
          effectiveToolMap,
          mcpManager,
          workspaceDir,
          toolsUsed,
          onToolStart,
          sanitizeError,
          getLoadedSecrets
        });
        if (onMixedContinuation && resolved?.id) {
          onMixedContinuation(resolved.id, bridgedOutputs);
        }
        if (resolved?.usage && typeof resolved.usage === "object") {
          sseRelay.lastUsage = resolved.usage;
        }
        const anonymizedResolved = anonymizeResponsesPayload(resolved, {
          publicModel,
          maskResponseModel,
          anonymizeConfig: sseRelay.anonymizeConfig,
          mapResponseId: sseRelay.mapResponseId
        });
        sanitizeErrorEnvelopes(anonymizedResolved, {
          scrubFn: sanitizeError,
          compiledFilter,
          matchedSet: sseRelay.matchedRules
        });
        const filtered = filterResponsesPayload(anonymizedResolved, compiledFilter);
        for (const r of filtered.matchedRules) sseRelay.matchedRules.add(r);
        const loadedSecrets = typeof getLoadedSecrets === "function" ? getLoadedSecrets() : [];
        scrubObjectExactSecrets(filtered.payload, loadedSecrets);

        const filteredPrior =
          session.rawPriorOutputItems.length > 0
            ? filterResponsesPayload(
                { output: structuredClone(session.rawPriorOutputItems) },
                compiledFilter
              ).payload.output
            : [];
        scrubObjectExactSecrets(filteredPrior, loadedSecrets);

        ensureSseHeaders();
        writeSyntheticResponsesSse(res, filtered.payload, publicModel, maskResponseModel, true, {
          skipCreated: session.started,
          outputIndexOffset: session.emittedItemCount,
          priorOutputItems: filteredPrior,
          startSequenceNumber: sseRelay.nextSequenceNumber
        });
        return {
          ok: true,
          headersSent: true,
          blockedBy: null,
          streamError: null,
          matchedRules: [...sseRelay.matchedRules],
          toolsUsed,
          rounds
        };
      }

      // Non-bridged round (plain text, client-only calls, incomplete/failed/error):
      // replay buffered events intact and emit the deferred terminal event last.
      flushBuffered();
      for (const ev of pendingToolEvents.splice(0)) {
        emitResponsesEvent(ev);
      }
      for (const ev of pendingNonToolEvents.splice(0)) {
        emitResponsesEvent(ev);
      }
      if (terminalEventObj) {
        emitResponsesEvent(terminalEventObj);
      }
      writeChunks(sseRelay.finish());
      ensureSseHeaders();
      if (!res.writableEnded) res.end();
      return {
        ok: true,
        headersSent: true,
        blockedBy: null,
        streamError: null,
        matchedRules: [...sseRelay.matchedRules],
        toolsUsed,
        rounds
      };
    }
  } catch (err) {
    if (err instanceof ResponseBlockedError) {
      if (!headersSent) {
        return {
          ok: true,
          headersSent: false,
          blockedBy: err.ruleName,
          streamError: null,
          matchedRules: [...sseRelay.matchedRules, err.ruleName],
          toolsUsed,
          rounds
        };
      }
      writeSseErrorAndDone(res, err, sanitizeError, compiledFilter);
      if (!res.writableEnded) res.end();
      return {
        ok: true,
        headersSent: true,
        blockedBy: err.ruleName,
        streamError: null,
        matchedRules: [...sseRelay.matchedRules, err.ruleName],
        toolsUsed,
        rounds
      };
    }
    if (!headersSent) throw err;
    writeSseErrorAndDone(res, err, sanitizeError, compiledFilter);
    if (!res.writableEnded) res.end();
    const rawMsg = err?.message || "Upstream stream interrupted";
    const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
    return {
      ok: true,
      headersSent: true,
      blockedBy: null,
      streamError: {
        status: isTimeout ? 504 : 502,
        message: sanitizeError ? sanitizeError(rawMsg) : rawMsg
      },
      matchedRules: [...sseRelay.matchedRules],
      toolsUsed,
      rounds
    };
  }

  if (!res.writableEnded) res.end();
  return {
    ok: true,
    headersSent,
    blockedBy: null,
    streamError: null,
    matchedRules: [...sseRelay.matchedRules],
    toolsUsed,
    rounds
  };
}

export function writeSyntheticChatSse(
  res,
  payload,
  publicModel,
  maskResponseModel = true,
  headersAlreadySent = false,
  options = {}
) {
  if (!headersAlreadySent && !res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
  }

  // Propagate in-band error-only JSON payloads as an SSE error event rather than a fake stop.
  if (payload?.error && (!Array.isArray(payload.choices) || payload.choices.length === 0)) {
    const errObj =
      typeof payload.error === "string"
        ? { message: payload.error, type: "upstream_error", code: "upstream_error" }
        : payload.error;
    res.write(serializeSseEvent("error", JSON.stringify({ error: errObj })));
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const choice = payload?.choices?.[0] || {};
  const msg = choice.message || {};
  const base = maskModelMetadata(
    {
      id: options.reuseId || payload?.id || "chatcmpl-relay",
      object: "chat.completion.chunk",
      created: payload?.created || Math.floor(Date.now() / 1000),
      model: payload?.model || publicModel
    },
    publicModel,
    maskResponseModel
  );

  if (!options.skipRole) {
    res.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
      })}\n\n`
    );
  }

  const delta = {};
  const content =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
        : "";
  const partRefusal = Array.isArray(msg.content)
    ? msg.content.map((p) => (typeof p?.refusal === "string" ? p.refusal : "")).join("")
    : "";
  const refusal =
    typeof msg.refusal === "string" && msg.refusal.length > 0 ? msg.refusal : partRefusal;

  if (content) delta.content = content;
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    delta.reasoning_content = msg.reasoning_content;
  }
  if (refusal) {
    delta.refusal = refusal;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    delta.tool_calls = msg.tool_calls.map((tc, idx) => ({ index: idx, ...tc }));
  }

  if (Object.keys(delta).length > 0) {
    res.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta, finish_reason: null }]
      })}\n\n`
    );
  }

  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason || "stop" }],
      ...(payload?.usage ? { usage: payload.usage } : {})
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function buildInitialResponsesItem(item, itemId) {
  const initial = { ...item, id: itemId, status: "in_progress" };
  if (Array.isArray(item.content)) initial.content = [];
  if (Array.isArray(item.summary)) initial.summary = [];
  if (item.type === "function_call") initial.arguments = "";
  if (typeof item.text === "string") initial.text = "";
  if (typeof item.refusal === "string") initial.refusal = "";
  return initial;
}

function buildInitialResponsesPart(part) {
  const initial = { ...part };
  if (typeof part.text === "string") initial.text = "";
  if (typeof part.refusal === "string") initial.refusal = "";
  if (typeof part.output_text === "string") initial.output_text = "";
  if (Array.isArray(part.annotations)) initial.annotations = [];
  return initial;
}

export function writeSyntheticResponsesSse(
  res,
  payload,
  publicModel,
  maskResponseModel = true,
  headersAlreadySent = false,
  options = {}
) {
  if (!headersAlreadySent && !res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
  }

  const masked = maskModelMetadata({ ...payload }, publicModel, maskResponseModel);
  const outputItems = Array.isArray(masked.output) ? masked.output : [];
  const outputIndexOffset = Number.isInteger(options.outputIndexOffset)
    ? options.outputIndexOffset
    : 0;
  const priorOutputItems = Array.isArray(options.priorOutputItems) ? options.priorOutputItems : [];
  let seq =
    typeof options.startSequenceNumber === "number" ? options.startSequenceNumber : 0;

  const emit = (eventName, body) => {
    res.write(
      serializeSseEvent(eventName, JSON.stringify({ ...body, sequence_number: seq++ }))
    );
  };

  // Propagate error-only JSON payloads as an SSE error event rather than response.completed.
  if (masked.error && !masked.id && outputItems.length === 0) {
    emit("error", { type: "error", error: masked.error });
    res.end();
    return;
  }

  if (!options.skipCreated) {
    emit("response.created", {
      type: "response.created",
      response: { ...masked, status: "in_progress", output: [] }
    });
  }

  if (outputItems.length > 0) {
    for (let i = 0; i < outputItems.length; i++) {
      const item = outputItems[i];
      if (!item || typeof item !== "object") continue;
      const outputIndex = outputIndexOffset + i;
      const itemId = item.id || `item_${outputIndex}`;

      emit("response.output_item.added", {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: buildInitialResponsesItem(item, itemId)
      });

      if (item.type === "function_call") {
        const argsStr = typeof item.arguments === "string" ? item.arguments : "";
        if (argsStr) {
          emit("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            item_id: itemId,
            output_index: outputIndex,
            delta: argsStr
          });
        }
        emit("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: itemId,
          output_index: outputIndex,
          arguments: argsStr
        });
      }

      if (Array.isArray(item.summary)) {
        for (let summaryIndex = 0; summaryIndex < item.summary.length; summaryIndex++) {
          const s = item.summary[summaryIndex];
          if (!s || typeof s !== "object") continue;
          emit("response.reasoning_summary_part.added", {
            type: "response.reasoning_summary_part.added",
            item_id: itemId,
            output_index: outputIndex,
            summary_index: summaryIndex,
            part: buildInitialResponsesPart(s)
          });
          if (typeof s.text === "string" && s.text) {
            emit("response.reasoning_summary_text.delta", {
              type: "response.reasoning_summary_text.delta",
              item_id: itemId,
              output_index: outputIndex,
              summary_index: summaryIndex,
              delta: s.text
            });
            emit("response.reasoning_summary_text.done", {
              type: "response.reasoning_summary_text.done",
              item_id: itemId,
              output_index: outputIndex,
              summary_index: summaryIndex,
              text: s.text
            });
          }
          emit("response.reasoning_summary_part.done", {
            type: "response.reasoning_summary_part.done",
            item_id: itemId,
            output_index: outputIndex,
            summary_index: summaryIndex,
            part: s
          });
        }
      }

      if (Array.isArray(item.content)) {
        for (let contentIndex = 0; contentIndex < item.content.length; contentIndex++) {
          const part = item.content[contentIndex];
          if (!part || typeof part !== "object") continue;
          emit("response.content_part.added", {
            type: "response.content_part.added",
            item_id: itemId,
            output_index: outputIndex,
            content_index: contentIndex,
            part: buildInitialResponsesPart(part)
          });
          if (typeof part.text === "string" && part.text) {
            const isReasoning = part.type === "reasoning_text" || item.type === "reasoning";
            const deltaType = isReasoning
              ? "response.reasoning_text.delta"
              : "response.output_text.delta";
            const doneType = isReasoning
              ? "response.reasoning_text.done"
              : "response.output_text.done";
            emit(deltaType, {
              type: deltaType,
              item_id: itemId,
              output_index: outputIndex,
              content_index: contentIndex,
              delta: part.text
            });
            emit(doneType, {
              type: doneType,
              item_id: itemId,
              output_index: outputIndex,
              content_index: contentIndex,
              text: part.text
            });
          } else if (typeof part.refusal === "string" && part.refusal) {
            emit("response.refusal.delta", {
              type: "response.refusal.delta",
              item_id: itemId,
              output_index: outputIndex,
              content_index: contentIndex,
              delta: part.refusal
            });
            emit("response.refusal.done", {
              type: "response.refusal.done",
              item_id: itemId,
              output_index: outputIndex,
              content_index: contentIndex,
              refusal: part.refusal
            });
          }
          emit("response.content_part.done", {
            type: "response.content_part.done",
            item_id: itemId,
            output_index: outputIndex,
            content_index: contentIndex,
            part
          });
        }
      }

      emit("response.output_item.done", {
        type: "response.output_item.done",
        output_index: outputIndex,
        item: { ...item, id: itemId }
      });
    }
  } else if (typeof masked.output_text === "string" && masked.output_text) {
    emit("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: outputIndexOffset,
      content_index: 0,
      delta: masked.output_text
    });
    emit("response.output_text.done", {
      type: "response.output_text.done",
      output_index: outputIndexOffset,
      content_index: 0,
      text: masked.output_text
    });
  }

  const finalResponse =
    priorOutputItems.length > 0
      ? { ...masked, output: [...priorOutputItems, ...outputItems] }
      : masked;

  const terminalEvent =
    finalResponse.status === "incomplete"
      ? "response.incomplete"
      : finalResponse.status === "failed" || finalResponse.error
        ? "response.failed"
        : "response.completed";

  emit(terminalEvent, {
    type: terminalEvent,
    response: finalResponse
  });
  res.end();
}
