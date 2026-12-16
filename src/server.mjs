import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  runChatMcpLoop,
  runChatMcpStreaming,
  runResponsesMcpLoop,
  runResponsesMcpStreaming
} from "./agent-loop.mjs";
import { normalizeConfig, resolveEffort, resolveModelRoute } from "./config.mjs";
import {
  ResponseBlockedError,
  applyTextFilter,
  compileFilterRules,
  filterChatCompletionPayload,
  filterResponsesPayload,
  sanitizeErrorEnvelopes
} from "./filter.mjs";
import { McpBridgeManager } from "./mcp-client.mjs";
import {
  anonymizeChatPayload,
  anonymizeResponsesPayload,
  applyEffortToPayload,
  applyPromptCacheKeyToPayload,
  generateSyntheticId,
  injectChatSystemPrompt,
  injectResponsesSystemPrompt,
  resolvePromptCacheKey,
  sanitizePublicErrorMessage,
  summarizeMediaStats
} from "./prompt.mjs";
import {
  createSecretResolver,
  scrubCredentialText,
  scrubObjectExactSecrets
} from "./secrets.mjs";
import {
  ChatCompletionsSseRelay,
  ResponsesSseRelay,
  pipeFilteredSseStream
} from "./sse.mjs";
import {
  loadWorkspaceInstructions,
  resolveAllowedWorkspace
} from "./workspace-docs.mjs";

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

function sendOpenAiError(
  res,
  statusCode,
  message,
  type = "relay_error",
  code = null,
  extraHeaders = {}
) {
  sendJson(
    res,
    statusCode,
    {
      error: {
        message,
        type,
        param: null,
        code
      }
    },
    extraHeaders
  );
}

function extractHostName(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return null;
    return trimmed.slice(1, end);
  }
  const colon = trimmed.indexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function isAllowedHost(req, configHost) {
  const hostName = extractHostName(req.headers.host);
  if (!hostName) return false;
  const allowed = new Set(["127.0.0.1", "localhost", "::1"]);
  if (typeof configHost === "string" && configHost.trim()) {
    allowed.add(configHost.trim().toLowerCase().replace(/^\[|\]$/g, ""));
  }
  return allowed.has(hostName);
}

function isAllowedOrigin(req, allowedOrigins) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === "") return true;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return false;
  return allowedOrigins.includes(origin);
}

function isJsonContentType(req) {
  const ct = req.headers["content-type"];
  if (typeof ct !== "string") return false;
  const mediaType = ct.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.resume();
      reject(
        Object.assign(new Error(`Request body exceeded limit of ${maxBytes} bytes`), {
          statusCode: 413,
          code: "payload_too_large",
          closeConnection: true
        })
      );
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        reject(
          Object.assign(new Error(`Request body exceeded limit of ${maxBytes} bytes`), {
            statusCode: 413,
            code: "payload_too_large",
            closeConnection: true
          })
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const alt = req.headers["x-api-key"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return "";
}

function parseBoolHeader(value, fallback) {
  if (typeof value !== "string") return fallback;
  const norm = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(norm)) return true;
  if (["0", "false", "no", "off"].includes(norm)) return false;
  return fallback;
}

function parseMcpModeHeader(value, fallback) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const norm = value.trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(norm)) return "off";
  if (["on", "always", "1", "true", "yes"].includes(norm)) return "always";
  if (norm === "auto") return "auto";
  return fallback;
}

function parseCsvHeader(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

const MAX_UPSTREAM_ERROR_BODY_BYTES = 65536;
const ALLOWED_AUDIT_USAGE_COUNTERS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cached_tokens"
];

function sanitizeAuditUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const out = {};
  for (const key of ALLOWED_AUDIT_USAGE_COUNTERS) {
    if (typeof usage[key] === "number" && Number.isFinite(usage[key])) {
      out[key] = usage[key];
    }
  }
  if (
    out.reasoning_tokens === undefined &&
    typeof usage.completion_tokens_details?.reasoning_tokens === "number" &&
    Number.isFinite(usage.completion_tokens_details.reasoning_tokens)
  ) {
    out.reasoning_tokens = usage.completion_tokens_details.reasoning_tokens;
  }
  if (
    out.reasoning_tokens === undefined &&
    typeof usage.output_tokens_details?.reasoning_tokens === "number" &&
    Number.isFinite(usage.output_tokens_details.reasoning_tokens)
  ) {
    out.reasoning_tokens = usage.output_tokens_details.reasoning_tokens;
  }
  if (
    out.cached_tokens === undefined &&
    typeof usage.prompt_tokens_details?.cached_tokens === "number" &&
    Number.isFinite(usage.prompt_tokens_details.cached_tokens)
  ) {
    out.cached_tokens = usage.prompt_tokens_details.cached_tokens;
  }
  if (
    out.cached_tokens === undefined &&
    typeof usage.input_tokens_details?.cached_tokens === "number" &&
    Number.isFinite(usage.input_tokens_details.cached_tokens)
  ) {
    out.cached_tokens = usage.input_tokens_details.cached_tokens;
  }
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) {
    out.cost = usage.cost;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeAuditMcpTools(toolsUsed, scrubFn) {
  if (!Array.isArray(toolsUsed)) return undefined;
  return toolsUsed.map((item) => {
    const out = {
      server: scrubFn(String(item?.server ?? "")).slice(0, 100),
      tool: scrubFn(String(item?.tool ?? "")).slice(0, 100),
      ok: Boolean(item?.ok)
    };
    if (typeof item?.durationMs === "number" && Number.isFinite(item.durationMs)) {
      out.durationMs = item.durationMs;
    }
    if (typeof item?.errorCode === "string" && item.errorCode) {
      out.errorCode = scrubFn(item.errorCode).slice(0, 64);
    }
    return out;
  });
}

function sanitizeAuditStrings(value, scrubFn) {
  if (typeof value === "string") return scrubFn(value);
  if (Array.isArray(value)) return value.map((v) => sanitizeAuditStrings(v, scrubFn));
  if (value && typeof value === "object") {
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = sanitizeAuditStrings(v, scrubFn);
    }
    return copy;
  }
  return value;
}

function appendAuditEntry(auditConfig, entry, scrubFn = null) {
  if (!auditConfig || !auditConfig.enabled || !auditConfig.path) return;
  try {
    const clean = { ...entry };
    if ("usage" in clean) {
      clean.usage = sanitizeAuditUsage(clean.usage);
    }
    if ("mcpToolsUsed" in clean) {
      clean.mcpToolsUsed = sanitizeAuditMcpTools(clean.mcpToolsUsed, scrubFn || ((s) => s));
    }
    if (typeof clean.error === "string") {
      clean.error = (scrubFn ? scrubFn(clean.error) : clean.error).slice(0, 200);
    }
    const finalEntry = scrubFn ? sanitizeAuditStrings(clean, scrubFn) : clean;
    fs.mkdirSync(path.dirname(auditConfig.path), { recursive: true, mode: 0o700 });
    fs.appendFileSync(auditConfig.path, `${JSON.stringify(finalEntry)}\n`, { mode: 0o600 });
  } catch {
    // Audit log errors should not break active requests.
  }
}

async function readBoundedText(upstreamRes, maxBytes = MAX_UPSTREAM_ERROR_BODY_BYTES, signal = null) {
  if (signal?.aborted) {
    throw (
      signal.reason || Object.assign(new Error("Upstream request timed out"), { name: "AbortError" })
    );
  }
  if (!upstreamRes.body || typeof upstreamRes.body.getReader !== "function") {
    const text = await upstreamRes.text();
    return text.slice(0, maxBytes);
  }
  const reader = upstreamRes.body.getReader();
  let onAbort = null;
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => {
          reader.cancel().catch(() => {});
          reject(
            signal.reason ||
              Object.assign(new Error("Upstream request timed out"), { name: "AbortError" })
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;

  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const readPromise = reader.read();
      const { value, done } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const remaining = maxBytes - total;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractRequestedEffort(body, req) {
  if (
    body.reasoning !== undefined &&
    (body.reasoning === null || typeof body.reasoning !== "object" || Array.isArray(body.reasoning))
  ) {
    throw Object.assign(new Error("Field 'reasoning' must be a JSON object"), {
      statusCode: 400,
      code: "invalid_request_error"
    });
  }

  const topEffort = body.reasoning_effort;
  const nestedEffort = body.reasoning?.effort;
  const hasTop = topEffort !== undefined && topEffort !== null && topEffort !== "";
  const hasNested = nestedEffort !== undefined && nestedEffort !== null && nestedEffort !== "";

  if (hasTop && hasNested) {
    if (typeof topEffort !== "string" || typeof nestedEffort !== "string") {
      throw Object.assign(new Error("Requested effort must be a string"), {
        statusCode: 400,
        code: "invalid_effort"
      });
    }
    if (topEffort.trim().toLowerCase() !== nestedEffort.trim().toLowerCase()) {
      throw Object.assign(
        new Error(
          `Conflicting effort values: reasoning_effort="${topEffort}" vs reasoning.effort="${nestedEffort}"`
        ),
        { statusCode: 400, code: "conflicting_effort" }
      );
    }
  }

  if (hasTop) return topEffort;
  if (hasNested) return nestedEffort;

  const headerEffort =
    typeof req.headers["x-relay-effort"] === "string"
      ? req.headers["x-relay-effort"].trim()
      : undefined;
  return headerEffort || undefined;
}

function createAbortTimer(controller, initialTimeoutMs, idleTimeoutMs) {
  let activeMs = initialTimeoutMs;
  let timer = null;

  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new Error("Upstream request timed out"));
    }, activeMs);
  };

  arm();

  return {
    switchToRequest() {
      activeMs = initialTimeoutMs;
      arm();
    },
    switchToIdle() {
      activeMs = idleTimeoutMs;
      arm();
    },
    touch() {
      arm();
    },
    pause() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    clear() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

function filterErrorMessage(safeMessage, compiledFilter) {
  if (!compiledFilter?.enabled) return safeMessage;
  try {
    return applyTextFilter(safeMessage, compiledFilter).text;
  } catch {
    return null;
  }
}

function buildCombinedSystemPromptConfig(config, workspaceDocsText, mcpInstructionsText) {
  const sections = [];
  if (config.systemPrompt.enabled && config.systemPrompt.text?.trim()) {
    sections.push(config.systemPrompt.text.trim());
  }
  // Place static MCP instructions before workspaceDocs (whose Active workspace path footer sits at the end)
  // to maximize upstream KV/prompt prefix cache reuse across projects, subdirs, and worktrees.
  if (mcpInstructionsText && mcpInstructionsText.trim()) {
    sections.push(`[Available MCP Server Instructions]\n${mcpInstructionsText.trim()}`);
  }
  if (workspaceDocsText && workspaceDocsText.trim()) {
    sections.push(workspaceDocsText.trim());
  }
  if (sections.length === 0) {
    return { enabled: false, mode: config.systemPrompt.mode, text: "" };
  }
  return {
    enabled: true,
    mode: config.systemPrompt.mode,
    text: sections.join("\n\n")
  };
}

export function createRelayServer(initialConfig, options = {}) {
  let config = normalizeConfig(initialConfig);
  let compiledFilter = compileFilterRules(config.responseFilter);
  const secrets = options.secretResolver || createSecretResolver();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const mixedBridgedOutputs = new Map(); // responseId -> function_call_output[] for previous_response_id continuation
  const MAX_MIXED_CONTINUATIONS = 256;

  function rememberMixedContinuation(responseId, outputs) {
    if (!responseId || !Array.isArray(outputs) || outputs.length === 0) return;
    if (mixedBridgedOutputs.has(responseId)) {
      mixedBridgedOutputs.delete(responseId);
    }
    mixedBridgedOutputs.set(responseId, outputs);
    while (mixedBridgedOutputs.size > MAX_MIXED_CONTINUATIONS) {
      const oldestKey = mixedBridgedOutputs.keys().next().value;
      mixedBridgedOutputs.delete(oldestKey);
    }
  }

  function consumeMixedContinuation(previousResponseId) {
    if (typeof previousResponseId !== "string" || !previousResponseId) return null;
    const saved = mixedBridgedOutputs.get(previousResponseId);
    if (!saved) return null;
    mixedBridgedOutputs.delete(previousResponseId);
    return saved;
  }

  // Bounded bidirectional map so anonymized Responses IDs (resp_...) seamlessly translate
  // back to the real upstream response.id on previous_response_id follow-ups.
  const MAX_RESPONSE_ID_MAPPINGS = 512;
  const publicToUpstreamResponseId = new Map();
  const upstreamToPublicResponseId = new Map();

  function mapUpstreamResponseId(upstreamId) {
    if (typeof upstreamId !== "string" || !upstreamId) return upstreamId;
    if (publicToUpstreamResponseId.has(upstreamId)) {
      return upstreamId;
    }
    const existing = upstreamToPublicResponseId.get(upstreamId);
    if (existing) {
      publicToUpstreamResponseId.delete(existing);
      publicToUpstreamResponseId.set(existing, upstreamId);
      return existing;
    }
    const pubId = generateSyntheticId("responses");
    upstreamToPublicResponseId.set(upstreamId, pubId);
    publicToUpstreamResponseId.set(pubId, upstreamId);
    while (publicToUpstreamResponseId.size > MAX_RESPONSE_ID_MAPPINGS) {
      const oldestPub = publicToUpstreamResponseId.keys().next().value;
      const oldestUp = publicToUpstreamResponseId.get(oldestPub);
      publicToUpstreamResponseId.delete(oldestPub);
      if (oldestUp) upstreamToPublicResponseId.delete(oldestUp);
    }
    return pubId;
  }

  function resolveUpstreamResponseId(publicOrUpstreamId) {
    if (typeof publicOrUpstreamId !== "string" || !publicOrUpstreamId) return publicOrUpstreamId;
    return publicToUpstreamResponseId.get(publicOrUpstreamId) || publicOrUpstreamId;
  }
  const mcpManager =
    options.mcpManager ||
    new McpBridgeManager(config.mcpBridge, {
      selfHost: config.host,
      selfPort: config.port,
      blockedEnvVars: config.secretEnvVars,
      fetchImpl
    });

  function sanitizeText(text, extraSecrets = []) {
    const loaded = typeof secrets.getLoadedSecrets === "function" ? secrets.getLoadedSecrets() : [];
    return scrubCredentialText(String(text || ""), [...extraSecrets, ...loaded]);
  }

  function writeAudit(entry, extraSecrets = []) {
    appendAuditEntry(config.auditLog, entry, (text) => sanitizeText(text, extraSecrets));
  }

  function updateConfig(nextRawConfig) {
    const nextConfig = normalizeConfig(nextRawConfig);
    const nextFilter = compileFilterRules(nextConfig.responseFilter);
    config = nextConfig;
    compiledFilter = nextFilter;
    secrets.clear();
    mcpManager.reload(nextConfig.mcpBridge, {
      selfHost: nextConfig.host,
      selfPort: server.address()?.port ?? nextConfig.port,
      blockedEnvVars: nextConfig.secretEnvVars,
      fetchImpl
    });
  }

  function verifyLocalAuth(req) {
    if (!config.localAuthToken) return true;
    const expected = secrets.resolve(config.localAuthToken, "localAuthToken");
    const provided = extractBearerToken(req);
    return Boolean(provided) && timingSafeEquals(provided, expected);
  }

  async function handleModels(req, res) {
    const seen = new Set();
    const models = [];
    const created = Math.floor(Date.now() / 1000);

    for (const alias of Object.keys(config.modelRoutes)) {
      if (seen.has(alias)) continue;
      seen.add(alias);
      models.push({
        id: alias,
        object: "model",
        created,
        owned_by: "local-relay"
      });
    }

    if (models.length === 0) {
      models.push({
        id: config.publicModelName || "default",
        object: "model",
        created,
        owned_by: "local-relay"
      });
    }

    if (config.exposeUpstreamModels) {
      const upstream = config.upstreams[config.defaultUpstream];
      const apiKey = secrets.resolve(upstream, `upstream:${config.defaultUpstream}`);
      const headers = {
        ...upstream.extraHeaders,
        [upstream.authHeader]: `${upstream.authPrefix}${apiKey}`
      };
      let upstreamRes;
      try {
        upstreamRes = await fetchImpl(`${upstream.baseUrl}/models`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(upstream.timeoutMs)
        });
      } catch (err) {
        sendOpenAiError(
          res,
          502,
          `Upstream /models failed: ${sanitizeText(err?.message || "network error", [apiKey])}`,
          "upstream_error"
        );
        return;
      }
      if (upstreamRes.ok) {
        const data = await upstreamRes.json();
        if (Array.isArray(data?.data)) {
          for (const item of data.data) {
            if (item?.id && !seen.has(item.id)) {
              seen.add(item.id);
              models.push(item);
            }
          }
        }
      }
    }

    sendJson(res, 200, { object: "list", data: models });
  }

  async function handleRelayTools(url, res) {
    const connect = url.searchParams.get("connect") === "1";
    let discovered = null;
    if (connect && config.mcpBridge.enabled) {
      const toolSet = await mcpManager.listTools();
      discovered = {
        tools: toolSet.openAiTools.map((t) => ({
          name: t.function.name,
          description: t.function.description
        })),
        errors: toolSet.errors
      };
    }

    const routeSummaries = {};
    for (const alias of Object.keys(config.modelRoutes)) {
      const route = resolveModelRoute(config, alias);
      const eff = resolveEffort({ config, route });
      routeSummaries[alias] = {
        defaultEffort: eff.effort,
        supportedEfforts: eff.supportedEfforts,
        effortParam: eff.effortParam
      };
    }

    sendJson(res, 200, {
      defaultEffort: config.defaultEffort,
      promptCache: {
        enabled: config.promptCache.enabled,
        mode: config.promptCache.mode
      },
      modelRoutes: routeSummaries,
      workspaceContext: {
        enabled: config.workspaceContext.enabled,
        defaultWorkspace: config.workspaceContext.defaultWorkspace,
        fileNames: config.workspaceContext.fileNames,
        allowedRoots: config.workspaceContext.allowedRoots
      },
      mcpBridge: await mcpManager.getStatus(),
      ...(discovered ? { discovered } : {})
    });
  }

  async function handleProxyJsonEndpoint(req, res, kind) {
    if (!isJsonContentType(req)) {
      sendOpenAiError(
        res,
        415,
        "Content-Type must be application/json",
        "invalid_request_error",
        "unsupported_media_type"
      );
      return;
    }

    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    const rawBody = await readRequestBody(req, config.maxBodyBytes);

    let body;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendOpenAiError(res, 400, "Invalid JSON request body", "invalid_request_error", "invalid_json");
      return;
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendOpenAiError(res, 400, "Request body must be a JSON object", "invalid_request_error");
      return;
    }

    if (kind === "chat") {
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        sendOpenAiError(
          res,
          400,
          "Field 'messages' must be a non-empty array",
          "invalid_request_error",
          "invalid_messages"
        );
        return;
      }
    } else if (body.input === undefined || body.input === null) {
      sendOpenAiError(
        res,
        400,
        "Field 'input' is required for /v1/responses",
        "invalid_request_error",
        "missing_input"
      );
      return;
    }

    const route = resolveModelRoute(config, body.model);
    const media = summarizeMediaStats(body);
    const requestedEffort = extractRequestedEffort(body, req);
    const resolvedEffort = resolveEffort({ config, route, requestedEffort });

    let workspaceHeader = "";
    if (typeof req.headers["x-relay-workspace-b64"] === "string") {
      const rawB64 = req.headers["x-relay-workspace-b64"].trim();
      if (rawB64) {
        if (!/^[A-Za-z0-9_-]+$/.test(rawB64)) {
          sendOpenAiError(
            res,
            400,
            "Invalid x-relay-workspace-b64 header",
            "invalid_request_error",
            "invalid_workspace"
          );
          return;
        }
        workspaceHeader = Buffer.from(rawB64, "base64url").toString("utf8").trim();
      }
    } else if (typeof req.headers["x-relay-workspace"] === "string") {
      workspaceHeader = req.headers["x-relay-workspace"].trim();
    }
    const workspacePath = workspaceHeader || config.workspaceContext.defaultWorkspace || "";
    const includeProjectDocs = parseBoolHeader(
      req.headers["x-relay-project-docs"],
      config.workspaceContext.enabled
    );

    let workspaceDocs = {
      workspaceDir: null,
      files: [],
      text: "",
      staticText: "",
      truncated: false
    };
    if (workspacePath && includeProjectDocs) {
      workspaceDocs = loadWorkspaceInstructions(workspacePath, {
        allowedRoots: config.workspaceContext.allowedRoots,
        fileNames: config.workspaceContext.fileNames,
        extraFiles: config.workspaceContext.extraFiles,
        maxTotalChars: config.workspaceContext.maxTotalChars
      });
    } else if (workspacePath) {
      const resolved = resolveAllowedWorkspace(workspacePath, config.workspaceContext.allowedRoots);
      workspaceDocs = {
        workspaceDir: resolved?.workspaceDir ?? null,
        files: [],
        text: "",
        staticText: "",
        truncated: false
      };
    }

    const mcpMode = parseMcpModeHeader(req.headers["x-relay-mcp"], config.mcpBridge.mode);
    const mcpServerFilter = parseCsvHeader(req.headers["x-relay-mcp-servers"]);
    const clientProvidedTools = Array.isArray(body.tools) && body.tools.length > 0;
    const shouldUseMcp =
      config.mcpBridge.enabled &&
      mcpMode !== "off" &&
      mcpManager.getConfiguredServerNames().length > 0 &&
      (mcpMode === "always" || !clientProvidedTools);

    let toolSet = null;
    if (shouldUseMcp) {
      const listed = await mcpManager.listTools({ serverFilter: mcpServerFilter });
      if (listed.openAiTools.length > 0) {
        toolSet = listed;
      }
    }

    const headerCacheKey =
      typeof req.headers["x-relay-cache-key"] === "string"
        ? req.headers["x-relay-cache-key"]
        : undefined;
    const resolvedPromptCache = resolvePromptCacheKey({
      config,
      route,
      body,
      headerCacheKey,
      staticSystemText: config.systemPrompt.enabled ? config.systemPrompt.text?.trim() || "" : "",
      staticWorkspaceText: workspaceDocs.staticText || "",
      mcpInstructionsText: toolSet?.instructionsText || "",
      mcpToolNames: toolSet ? toolSet.openAiTools.map((t) => t.function.name) : []
    });

    const effectivePromptConfig = buildCombinedSystemPromptConfig(
      config,
      workspaceDocs.text,
      toolSet?.instructionsText || ""
    );

    if (kind === "chat" && toolSet && toolSet.openAiTools.length > 0) {
      if (body.n !== undefined && body.n !== null && Number(body.n) > 1) {
        sendOpenAiError(
          res,
          400,
          "Parameter 'n' > 1 is not supported when MCP tool bridging is active; pass x-relay-mcp: off or set n=1",
          "invalid_request_error",
          "unsupported_parameter"
        );
        return;
      }
    }

    let outboundBody = {
      ...body,
      model: route.upstreamModel
    };

    // If continuing a Responses chain, translate anonymized previous_response_id back to the
    // real upstream ID and prepend any saved bridged function_call_outputs from a mixed turn.
    if (kind === "responses" && typeof outboundBody.previous_response_id === "string") {
      const rawPrevId = outboundBody.previous_response_id;
      const upstreamPrevId = resolveUpstreamResponseId(rawPrevId);
      if (upstreamPrevId !== rawPrevId) {
        outboundBody = { ...outboundBody, previous_response_id: upstreamPrevId };
      }
      const savedOutputs =
        consumeMixedContinuation(upstreamPrevId) || consumeMixedContinuation(rawPrevId);
      if (savedOutputs && savedOutputs.length > 0) {
        const existingInput = Array.isArray(outboundBody.input)
          ? outboundBody.input
          : typeof outboundBody.input === "string"
            ? [{ role: "user", content: [{ type: "input_text", text: outboundBody.input }] }]
            : [];
        outboundBody = {
          ...outboundBody,
          input: [...savedOutputs, ...existingInput]
        };
      }
    }

    outboundBody = applyEffortToPayload(
      outboundBody,
      kind,
      resolvedEffort.effort,
      resolvedEffort.effortParam
    );

    outboundBody = applyPromptCacheKeyToPayload(outboundBody, resolvedPromptCache.key);

    if (kind === "chat") {
      outboundBody = injectChatSystemPrompt(outboundBody, effectivePromptConfig);
    } else {
      outboundBody = injectResponsesSystemPrompt(outboundBody, effectivePromptConfig);
    }

    const apiKey = secrets.resolve(route.upstream, `upstream:${route.upstreamName}`);
    const getLoadedSecrets = () => [
      apiKey,
      ...(typeof secrets.getLoadedSecrets === "function" ? secrets.getLoadedSecrets() : [])
    ];
    const scrub = (msg) => sanitizeText(msg, [apiKey]);
    const upstreamPath = kind === "chat" ? "/chat/completions" : "/responses";
    const upstreamUrl = `${route.upstream.baseUrl}${upstreamPath}`;

    const makeHeaders = (acceptStream) => ({
      "content-type": "application/json",
      accept: acceptStream ? "text/event-stream, application/json" : "application/json",
      ...route.upstream.extraHeaders,
      [route.upstream.authHeader]: `${route.upstream.authPrefix}${apiKey}`
    });

    const controller = new AbortController();
    const timer = createAbortTimer(controller, route.upstream.timeoutMs, config.streamIdleTimeoutMs);
    const onClientClose = () => {
      if (!res.writableEnded) {
        controller.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClientClose);

    const stripRelayHeaders = Boolean(config.anonymizeResponse?.stripRelayHeaders);
    const buildRelayHeaders = (extra = {}) =>
      stripRelayHeaders
        ? {}
        : {
            "x-relay-workspace-docs": String(workspaceDocs.files.length),
            ...(resolvedEffort.effort ? { "x-relay-effort": resolvedEffort.effort } : {}),
            ...(resolvedPromptCache.key ? { "x-relay-cache-key": resolvedPromptCache.key } : {}),
            ...extra
          };

    const sseResponseHeaders = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...buildRelayHeaders()
    };

    const handleUpstreamError = async (upstreamRes) => {
      timer.switchToRequest();
      let errText = "";
      try {
        errText = await readBoundedText(
          upstreamRes,
          MAX_UPSTREAM_ERROR_BODY_BYTES,
          controller.signal
        );
      } catch (err) {
        if (res.writableEnded || controller.signal.reason?.message === "Client disconnected") {
          return;
        }
        const rawMsg = err?.message || "Upstream error body interrupted";
        const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
        const status = isTimeout ? 504 : 502;
        writeAudit(
          {
            ts: new Date().toISOString(),
            requestId,
            endpoint: upstreamPath,
            upstream: route.upstreamName,
            requestedModel: body.model ?? null,
            publicModel: route.publicModel,
            effort: resolvedEffort.effort,
            stream: Boolean(body.stream),
            imageCount: media.imageCount,
            totalImageBytes: media.totalImageBytes,
            workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
            status,
            error: isTimeout ? "timeout" : "upstream_error_body_failed",
            durationMs: Date.now() - startedAt
          },
          [apiKey]
        );
        sendOpenAiError(
          res,
          status,
          isTimeout ? "Upstream request timed out" : `Upstream returned HTTP ${upstreamRes.status}`,
          "upstream_error"
        );
        return;
      }

      let safeMessage = `Upstream returned HTTP ${upstreamRes.status}`;
      try {
        const parsedErr = JSON.parse(errText);
        if (typeof parsedErr?.error?.message === "string") {
          safeMessage = parsedErr.error.message;
        }
      } catch {
        // Keep generic summary for non-JSON error bodies to avoid leaking upstream internals.
      }
      safeMessage = scrub(safeMessage);
      if (config.anonymizeResponse?.mode !== "off") {
        safeMessage = sanitizePublicErrorMessage(safeMessage);
      }
      const filteredMsg = filterErrorMessage(safeMessage, compiledFilter);
      if (filteredMsg !== null) {
        safeMessage = scrub(filteredMsg);
      } else {
        safeMessage = `Upstream returned HTTP ${upstreamRes.status}`;
      }

      writeAudit(
        {
          ts: new Date().toISOString(),
          requestId,
          endpoint: upstreamPath,
          upstream: route.upstreamName,
          requestedModel: body.model ?? null,
          publicModel: route.publicModel,
          effort: resolvedEffort.effort,
          stream: Boolean(body.stream),
          imageCount: media.imageCount,
          totalImageBytes: media.totalImageBytes,
          workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
          status: upstreamRes.status,
          durationMs: Date.now() - startedAt
        },
        [apiKey]
      );
      sendOpenAiError(res, upstreamRes.status, safeMessage, "upstream_error");
    };

    try {
      // MCP tool-calling path (both incremental streaming and non-streaming JSON)
      if (toolSet && toolSet.openAiTools.length > 0) {
        if (body.stream) {
          const sseRelay =
            kind === "chat"
              ? new ChatCompletionsSseRelay({
                  compiledFilter,
                  publicModel: route.publicModel,
                  maskResponseModel: config.maskResponseModel,
                  sanitizeText: scrub,
                  loadedSecrets: getLoadedSecrets(),
                  anonymizeConfig: config.anonymizeResponse
                })
              : new ResponsesSseRelay({
                  compiledFilter,
                  publicModel: route.publicModel,
                  maskResponseModel: config.maskResponseModel,
                  sanitizeText: scrub,
                  loadedSecrets: getLoadedSecrets(),
                  anonymizeConfig: config.anonymizeResponse,
                  mapResponseId: mapUpstreamResponseId
                });

          let roundSwitchedToIdle = false;
          const openUpstreamStream = async (roundBody) => {
            roundSwitchedToIdle = false;
            timer.switchToRequest();
            return fetchImpl(upstreamUrl, {
              method: "POST",
              headers: makeHeaders(true),
              body: JSON.stringify(roundBody),
              signal: controller.signal
            });
          };
          const onStreamChunk = () => {
            if (!roundSwitchedToIdle) {
              roundSwitchedToIdle = true;
              timer.switchToIdle();
            } else {
              timer.touch();
            }
          };

          let streamLoopRes;
          try {
            streamLoopRes =
              kind === "chat"
                ? await runChatMcpStreaming({
                    outboundBody,
                    openUpstreamStream,
                    res,
                    sseHeaders: sseResponseHeaders,
                    sseRelay,
                    compiledFilter,
                    publicModel: route.publicModel,
                    maskResponseModel: config.maskResponseModel,
                    mcpManager,
                    toolSet,
                    workspaceDir: workspaceDocs.workspaceDir,
                    maxToolRounds: config.mcpBridge.maxToolRounds,
                    onChunk: onStreamChunk,
                    onToolStart: () => timer.pause(),
                    sanitizeError: scrub,
                    getLoadedSecrets
                  })
                : await runResponsesMcpStreaming({
                    outboundBody,
                    openUpstreamStream,
                    res,
                    sseHeaders: sseResponseHeaders,
                    sseRelay,
                    compiledFilter,
                    publicModel: route.publicModel,
                    maskResponseModel: config.maskResponseModel,
                    mcpManager,
                    toolSet,
                    workspaceDir: workspaceDocs.workspaceDir,
                    maxToolRounds: config.mcpBridge.maxToolRounds,
                    onChunk: onStreamChunk,
                    onToolStart: () => timer.pause(),
                    sanitizeError: scrub,
                    getLoadedSecrets,
                    onMixedContinuation: rememberMixedContinuation
                  });
          } catch (err) {
            const rawMsg = err?.message || "network error";
            const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
            const status = Number.isInteger(err?.statusCode)
              ? err.statusCode
              : isTimeout
                ? 504
                : 502;
            const safeErr = isTimeout
              ? "Upstream request timed out"
              : `Upstream request failed: ${scrub(rawMsg)}`;
            writeAudit(
              {
                ts: new Date().toISOString(),
                requestId,
                endpoint: upstreamPath,
                upstream: route.upstreamName,
                requestedModel: body.model ?? null,
                publicModel: route.publicModel,
                effort: resolvedEffort.effort,
                stream: true,
                imageCount: media.imageCount,
                totalImageBytes: media.totalImageBytes,
                workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
                status,
                error: isTimeout ? "timeout" : "upstream_error",
                durationMs: Date.now() - startedAt
              },
              [apiKey]
            );
            if (!res.headersSent) {
              sendOpenAiError(res, status, safeErr, "upstream_error");
            } else if (!res.writableEnded) {
              res.end();
            }
            return;
          }

          if (!streamLoopRes.ok && streamLoopRes.upstreamRes) {
            await handleUpstreamError(streamLoopRes.upstreamRes);
            return;
          }

          if (streamLoopRes.blockedBy && !streamLoopRes.headersSent) {
            writeAudit(
              {
                ts: new Date().toISOString(),
                requestId,
                endpoint: upstreamPath,
                upstream: route.upstreamName,
                requestedModel: body.model ?? null,
                publicModel: route.publicModel,
                effort: resolvedEffort.effort,
                stream: true,
                imageCount: media.imageCount,
                totalImageBytes: media.totalImageBytes,
                workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
                mcpToolsUsed: streamLoopRes.toolsUsed,
                toolRounds: streamLoopRes.rounds,
                status: 422,
                blockedBy: streamLoopRes.blockedBy,
                durationMs: Date.now() - startedAt
              },
              [apiKey]
            );
            sendOpenAiError(
              res,
              422,
              `Response blocked by filter rule "${streamLoopRes.blockedBy}"`,
              "relay_filter_error",
              "response_filtered"
            );
            return;
          }

          writeAudit(
            {
              ts: new Date().toISOString(),
              requestId,
              endpoint: upstreamPath,
              upstream: route.upstreamName,
              requestedModel: body.model ?? null,
              publicModel: route.publicModel,
              effort: resolvedEffort.effort,
              promptCacheKey: resolvedPromptCache.key,
              stream: true,
              imageCount: media.imageCount,
              totalImageBytes: media.totalImageBytes,
              workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
              mcpToolsUsed: streamLoopRes.toolsUsed,
              toolRounds: streamLoopRes.rounds,
              status: streamLoopRes.blockedBy
                ? 422
                : streamLoopRes.streamError
                  ? streamLoopRes.streamError.status
                  : 200,
              matchedFilterRules: streamLoopRes.matchedRules,
              blockedBy: streamLoopRes.blockedBy,
              usage: sseRelay.lastUsage ?? null,
              ...(streamLoopRes.streamError ? { error: streamLoopRes.streamError.message } : {}),
              durationMs: Date.now() - startedAt
            },
            [apiKey]
          );
          return;
        }

        const callUpstreamJson = async (roundBody) => {
          timer.switchToRequest();
          const upstreamRes = await fetchImpl(upstreamUrl, {
            method: "POST",
            headers: makeHeaders(false),
            body: JSON.stringify(roundBody),
            signal: controller.signal
          });
          if (!upstreamRes.ok) {
            return { ok: false, response: upstreamRes };
          }
          const text = await upstreamRes.text();
          let payload;
          try {
            payload = JSON.parse(text);
          } catch {
            throw Object.assign(new Error("Upstream returned non-JSON response"), {
              statusCode: 502,
              code: "upstream_non_json"
            });
          }
          return { ok: true, payload };
        };

        let loopResult;
        try {
          loopResult =
            kind === "chat"
              ? await runChatMcpLoop({
                  outboundBody,
                  callUpstream: callUpstreamJson,
                  mcpManager,
                  toolSet,
                  workspaceDir: workspaceDocs.workspaceDir,
                  maxToolRounds: config.mcpBridge.maxToolRounds,
                  onToolStart: () => timer.pause(),
                  sanitizeError: scrub,
                  getLoadedSecrets
                })
              : await runResponsesMcpLoop({
                  outboundBody,
                  callUpstream: callUpstreamJson,
                  mcpManager,
                  toolSet,
                  workspaceDir: workspaceDocs.workspaceDir,
                  maxToolRounds: config.mcpBridge.maxToolRounds,
                  onToolStart: () => timer.pause(),
                  sanitizeError: scrub,
                  getLoadedSecrets,
                  onMixedContinuation: rememberMixedContinuation
                });
        } catch (err) {
          const rawMsg = err?.message || "network error";
          const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
          const status = Number.isInteger(err?.statusCode)
            ? err.statusCode
            : isTimeout
              ? 504
              : 502;
          writeAudit(
            {
              ts: new Date().toISOString(),
              requestId,
              endpoint: upstreamPath,
              upstream: route.upstreamName,
              requestedModel: body.model ?? null,
              publicModel: route.publicModel,
              effort: resolvedEffort.effort,
              stream: false,
              imageCount: media.imageCount,
              totalImageBytes: media.totalImageBytes,
              workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
              status,
              error: isTimeout ? "timeout" : "upstream_error",
              durationMs: Date.now() - startedAt
            },
            [apiKey]
          );
          sendOpenAiError(
            res,
            status,
            isTimeout ? "Upstream request timed out" : `Upstream request failed: ${scrub(rawMsg)}`,
            "upstream_error"
          );
          return;
        }

        if (!loopResult.ok) {
          await handleUpstreamError(loopResult.upstream.response);
          return;
        }

        let payload = loopResult.payload;
        const rawUsage = payload?.usage ?? null;
        payload =
          kind === "chat"
            ? anonymizeChatPayload(payload, {
                publicModel: route.publicModel,
                maskResponseModel: config.maskResponseModel,
                anonymizeConfig: config.anonymizeResponse,
                syntheticId: config.anonymizeResponse?.rewriteIds
                  ? generateSyntheticId("chat")
                  : null
              })
            : anonymizeResponsesPayload(payload, {
                publicModel: route.publicModel,
                maskResponseModel: config.maskResponseModel,
                anonymizeConfig: config.anonymizeResponse,
                mapResponseId: mapUpstreamResponseId
              });

        const matchedSet = new Set();
        try {
          sanitizeErrorEnvelopes(payload, {
            scrubFn: scrub,
            compiledFilter,
            matchedSet
          });
          const filtered =
            kind === "chat"
              ? filterChatCompletionPayload(payload, compiledFilter)
              : filterResponsesPayload(payload, compiledFilter);
          payload = filtered.payload;
          for (const r of filtered.matchedRules) matchedSet.add(r);
          scrubObjectExactSecrets(payload, getLoadedSecrets());
        } catch (err) {
          if (err instanceof ResponseBlockedError) {
            writeAudit(
              {
                ts: new Date().toISOString(),
                requestId,
                endpoint: upstreamPath,
                upstream: route.upstreamName,
                requestedModel: body.model ?? null,
                publicModel: route.publicModel,
                effort: resolvedEffort.effort,
                stream: false,
                imageCount: media.imageCount,
                totalImageBytes: media.totalImageBytes,
                workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
                mcpToolsUsed: loopResult.toolsUsed,
                toolRounds: loopResult.rounds,
                status: 422,
                blockedBy: err.ruleName,
                durationMs: Date.now() - startedAt
              },
              [apiKey]
            );
            sendOpenAiError(res, 422, err.message, "relay_filter_error", err.code);
            return;
          }
          throw err;
        }

        writeAudit(
          {
            ts: new Date().toISOString(),
            requestId,
            endpoint: upstreamPath,
            upstream: route.upstreamName,
            requestedModel: body.model ?? null,
            publicModel: route.publicModel,
            effort: resolvedEffort.effort,
            promptCacheKey: resolvedPromptCache.key,
            stream: false,
            imageCount: media.imageCount,
            totalImageBytes: media.totalImageBytes,
            workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
            mcpToolsUsed: loopResult.toolsUsed,
            toolRounds: loopResult.rounds,
            status: 200,
            matchedFilterRules: [...matchedSet],
            usage: rawUsage,
            durationMs: Date.now() - startedAt
          },
          [apiKey]
        );

        sendJson(
          res,
          200,
          payload,
          buildRelayHeaders({ "x-relay-mcp-tools-used": String(loopResult.toolsUsed.length) })
        );
        return;
      }

      // Direct passthrough path (no MCP tools active)
      let upstreamRes;
      try {
        upstreamRes = await fetchImpl(upstreamUrl, {
          method: "POST",
          headers: makeHeaders(Boolean(outboundBody.stream)),
          body: JSON.stringify(outboundBody),
          signal: controller.signal
        });
      } catch (err) {
        const rawMsg = err?.message || "network error";
        const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
        const status = isTimeout ? 504 : 502;
        writeAudit(
          {
            ts: new Date().toISOString(),
            requestId,
            endpoint: upstreamPath,
            upstream: route.upstreamName,
            requestedModel: body.model ?? null,
            publicModel: route.publicModel,
            effort: resolvedEffort.effort,
            stream: Boolean(outboundBody.stream),
            imageCount: media.imageCount,
            totalImageBytes: media.totalImageBytes,
            workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
            status,
            durationMs: Date.now() - startedAt,
            error: isTimeout ? "timeout" : "upstream_fetch_failed"
          },
          [apiKey]
        );
        sendOpenAiError(
          res,
          status,
          isTimeout ? "Upstream request timed out" : `Upstream request failed: ${scrub(rawMsg)}`,
          "upstream_error"
        );
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") || "application/json";

      if (!upstreamRes.ok) {
        await handleUpstreamError(upstreamRes);
        return;
      }

      if (outboundBody.stream && contentType.includes("text/event-stream") && upstreamRes.body) {
        res.writeHead(200, sseResponseHeaders);
        const sseRelay =
          kind === "chat"
            ? new ChatCompletionsSseRelay({
                compiledFilter,
                publicModel: route.publicModel,
                maskResponseModel: config.maskResponseModel,
                sanitizeText: scrub,
                loadedSecrets: getLoadedSecrets(),
                anonymizeConfig: config.anonymizeResponse
              })
            : new ResponsesSseRelay({
                compiledFilter,
                publicModel: route.publicModel,
                maskResponseModel: config.maskResponseModel,
                sanitizeText: scrub,
                loadedSecrets: getLoadedSecrets(),
                anonymizeConfig: config.anonymizeResponse,
                mapResponseId: mapUpstreamResponseId
              });

        let switchedToIdle = false;
        const onChunk = () => {
          if (!switchedToIdle) {
            switchedToIdle = true;
            timer.switchToIdle();
          } else {
            timer.touch();
          }
        };

        const streamResult = await pipeFilteredSseStream({
          upstreamBody: upstreamRes.body,
          res,
          relay: sseRelay,
          onChunk,
          sanitizeError: scrub
        });
        writeAudit(
          {
            ts: new Date().toISOString(),
            requestId,
            endpoint: upstreamPath,
            upstream: route.upstreamName,
            requestedModel: body.model ?? null,
            publicModel: route.publicModel,
            effort: resolvedEffort.effort,
            promptCacheKey: resolvedPromptCache.key,
            stream: true,
            imageCount: media.imageCount,
            totalImageBytes: media.totalImageBytes,
            workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
            status: streamResult.blockedBy
              ? 422
              : streamResult.streamError
                ? streamResult.streamError.status
                : 200,
            matchedFilterRules: streamResult.matchedRules,
            blockedBy: streamResult.blockedBy,
            usage: sseRelay.lastUsage ?? null,
            ...(streamResult.streamError ? { error: streamResult.streamError.message } : {}),
            durationMs: Date.now() - startedAt
          },
          [apiKey]
        );
        return;
      }

      let responseText;
      try {
        responseText = await upstreamRes.text();
      } catch (err) {
        if (res.writableEnded) return;
        const rawMsg = err?.message || "Upstream response interrupted";
        const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
        const status = isTimeout ? 504 : 502;
        writeAudit(
          {
            ts: new Date().toISOString(),
            requestId,
            endpoint: upstreamPath,
            upstream: route.upstreamName,
            requestedModel: body.model ?? null,
            publicModel: route.publicModel,
            effort: resolvedEffort.effort,
            promptCacheKey: resolvedPromptCache.key,
            stream: false,
            imageCount: media.imageCount,
            totalImageBytes: media.totalImageBytes,
            workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
            status,
            durationMs: Date.now() - startedAt,
            error: isTimeout ? "timeout" : "upstream_body_failed"
          },
          [apiKey]
        );
        sendOpenAiError(
          res,
          status,
          isTimeout ? "Upstream request timed out" : `Upstream request failed: ${scrub(rawMsg)}`,
          "upstream_error"
        );
        return;
      }

      let payload;
      try {
        payload = JSON.parse(responseText);
      } catch {
        sendOpenAiError(res, 502, "Upstream returned non-JSON response", "upstream_error");
        return;
      }

      const rawUsage = payload?.usage ?? null;
      payload =
        kind === "chat"
          ? anonymizeChatPayload(payload, {
              publicModel: route.publicModel,
              maskResponseModel: config.maskResponseModel,
              anonymizeConfig: config.anonymizeResponse,
              syntheticId: config.anonymizeResponse?.rewriteIds
                ? generateSyntheticId("chat")
                : null
            })
          : anonymizeResponsesPayload(payload, {
              publicModel: route.publicModel,
              maskResponseModel: config.maskResponseModel,
              anonymizeConfig: config.anonymizeResponse,
              mapResponseId: mapUpstreamResponseId
            });

      const matchedSet = new Set();
      try {
        sanitizeErrorEnvelopes(payload, {
          scrubFn: scrub,
          compiledFilter,
          matchedSet
        });
        const filtered =
          kind === "chat"
            ? filterChatCompletionPayload(payload, compiledFilter)
            : filterResponsesPayload(payload, compiledFilter);
        payload = filtered.payload;
        for (const r of filtered.matchedRules) matchedSet.add(r);
        scrubObjectExactSecrets(payload, getLoadedSecrets());
      } catch (err) {
        if (err instanceof ResponseBlockedError) {
          writeAudit(
            {
              ts: new Date().toISOString(),
              requestId,
              endpoint: upstreamPath,
              upstream: route.upstreamName,
              requestedModel: body.model ?? null,
              publicModel: route.publicModel,
              effort: resolvedEffort.effort,
              stream: false,
              imageCount: media.imageCount,
              totalImageBytes: media.totalImageBytes,
              workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
              status: 422,
              blockedBy: err.ruleName,
              durationMs: Date.now() - startedAt
            },
            [apiKey]
          );
          sendOpenAiError(res, 422, err.message, "relay_filter_error", err.code);
          return;
        }
        throw err;
      }

      writeAudit(
        {
          ts: new Date().toISOString(),
          requestId,
          endpoint: upstreamPath,
          upstream: route.upstreamName,
          requestedModel: body.model ?? null,
          publicModel: route.publicModel,
          effort: resolvedEffort.effort,
          promptCacheKey: resolvedPromptCache.key,
          stream: false,
          imageCount: media.imageCount,
          totalImageBytes: media.totalImageBytes,
          workspaceDocsLoaded: workspaceDocs.files.map((f) => f.label),
          status: 200,
          matchedFilterRules: [...matchedSet],
          usage: rawUsage,
          durationMs: Date.now() - startedAt
        },
        [apiKey]
      );

      sendJson(res, 200, payload, buildRelayHeaders());
    } finally {
      timer.clear();
      res.off("close", onClientClose);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req, config.host)) {
        sendOpenAiError(
          res,
          421,
          "Disallowed Host header",
          "security_error",
          "invalid_host"
        );
        return;
      }

      if (!isAllowedOrigin(req, config.allowedOrigins)) {
        sendOpenAiError(
          res,
          403,
          "Cross-origin requests are not allowed",
          "security_error",
          "origin_not_allowed"
        );
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, {
          status: "ok",
          host: config.host,
          port: server.address()?.port ?? config.port,
          upstreams: Object.keys(config.upstreams),
          modelRoutes: Object.keys(config.modelRoutes),
          defaultEffort: config.defaultEffort,
          promptCacheEnabled: config.promptCache.enabled,
          promptCacheMode: config.promptCache.mode,
          anonymizeResponseMode: config.anonymizeResponse.mode,
          systemPromptEnabled: config.systemPrompt.enabled,
          responseFilterEnabled: compiledFilter.enabled,
          filterRuleCount: compiledFilter.rules.length,
          maskResponseModel: config.maskResponseModel,
          localAuthRequired: Boolean(config.localAuthToken),
          workspaceContextEnabled: config.workspaceContext.enabled,
          mcpBridgeEnabled: config.mcpBridge.enabled,
          mcpConfiguredServers: mcpManager.getConfiguredServerNames()
        });
        return;
      }

      if (!verifyLocalAuth(req)) {
        sendOpenAiError(res, 401, "Unauthorized local relay request", "authentication_error");
        return;
      }

      if (req.method === "GET" && pathname === "/v1/models") {
        await handleModels(req, res);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/relay/tools") {
        await handleRelayTools(url, res);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        await handleProxyJsonEndpoint(req, res, "chat");
        return;
      }

      if (req.method === "POST" && pathname === "/v1/responses") {
        await handleProxyJsonEndpoint(req, res, "responses");
        return;
      }

      sendOpenAiError(
        res,
        404,
        `Unsupported route: ${req.method} ${pathname}`,
        "invalid_request_error",
        "not_found"
      );
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      const code = err?.code || "internal_error";
      const safeMsg = sanitizeText(err?.message || "Internal relay error");
      if (!res.headersSent) {
        const extraHeaders = err?.closeConnection || status === 413 ? { connection: "close" } : {};
        sendOpenAiError(res, status, safeMsg, "relay_error", code, extraHeaders);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return {
    server,
    mcpManager,
    getConfig: () => config,
    getCompiledFilter: () => compiledFilter,
    updateConfig,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          resolve(server.address());
        });
      });
    },
    close() {
      mcpManager.closeAll();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      });
    }
  };
}
