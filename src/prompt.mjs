import crypto from "node:crypto";

function prependToContent(existing, instruction, mode) {
  if (typeof existing === "string") {
    if (!existing.trim()) return instruction;
    return mode === "append" ? `${existing}\n\n${instruction}` : `${instruction}\n\n${existing}`;
  }
  if (Array.isArray(existing)) {
    const part = { type: "text", text: instruction };
    return mode === "append" ? [...existing, part] : [part, ...existing];
  }
  return instruction;
}

export function injectChatSystemPrompt(body, systemPromptConfig) {
  if (
    !body ||
    typeof body !== "object" ||
    !systemPromptConfig ||
    !systemPromptConfig.enabled ||
    !systemPromptConfig.text ||
    !systemPromptConfig.text.trim()
  ) {
    return body;
  }

  const instruction = systemPromptConfig.text.trim();
  const mode = systemPromptConfig.mode || "prepend";
  const messages = Array.isArray(body.messages) ? body.messages.map((m) => ({ ...m })) : [];

  if (mode === "separate") {
    return {
      ...body,
      messages: [{ role: "system", content: instruction }, ...messages]
    };
  }

  // Merge into an existing leading system/developer message to avoid providers that
  // reject multiple consecutive system messages.
  const firstIdx = messages.findIndex(
    (m) => m && (m.role === "system" || m.role === "developer")
  );
  if (firstIdx !== -1) {
    messages[firstIdx] = {
      ...messages[firstIdx],
      content: prependToContent(messages[firstIdx].content, instruction, mode)
    };
    return { ...body, messages };
  }

  return {
    ...body,
    messages: [{ role: "system", content: instruction }, ...messages]
  };
}

export function injectResponsesSystemPrompt(body, systemPromptConfig) {
  if (
    !body ||
    typeof body !== "object" ||
    !systemPromptConfig ||
    !systemPromptConfig.enabled ||
    !systemPromptConfig.text ||
    !systemPromptConfig.text.trim()
  ) {
    return body;
  }

  const instruction = systemPromptConfig.text.trim();
  const mode = systemPromptConfig.mode || "prepend";
  const existing = typeof body.instructions === "string" ? body.instructions.trim() : "";

  let merged;
  if (!existing) {
    merged = instruction;
  } else if (mode === "append") {
    merged = `${existing}\n\n${instruction}`;
  } else {
    merged = `${instruction}\n\n${existing}`;
  }

  return {
    ...body,
    instructions: merged
  };
}

const VENDOR_METADATA_KEYS = [
  "system_fingerprint",
  "provider",
  "vendor",
  "upstream_model",
  "model_provider",
  "x_groq",
  "service_tier",
  "native_finish_reason",
  "reasoning_details"
];

export function maskModelMetadata(payload, publicModel, enabled = true) {
  if (!enabled || !payload || typeof payload !== "object") return payload;
  if (typeof payload.model === "string" && publicModel) {
    payload.model = publicModel;
  }
  for (const key of VENDOR_METADATA_KEYS) {
    if (key in payload) {
      delete payload[key];
    }
  }
  if (payload.response && typeof payload.response === "object" && !Array.isArray(payload.response)) {
    maskModelMetadata(payload.response, publicModel, enabled);
  }
  return payload;
}

function stripEffortFields(body) {
  const cleaned = { ...body };
  delete cleaned.reasoning_effort;
  if (
    cleaned.reasoning &&
    typeof cleaned.reasoning === "object" &&
    !Array.isArray(cleaned.reasoning)
  ) {
    const nextReasoning = { ...cleaned.reasoning };
    delete nextReasoning.effort;
    if (Object.keys(nextReasoning).length === 0) {
      delete cleaned.reasoning;
    } else {
      cleaned.reasoning = nextReasoning;
    }
  }
  return cleaned;
}

export function applyEffortToPayload(body, kind, effort, effortParam = "auto") {
  if (!body || typeof body !== "object") return body;
  if (!effort || effortParam === "none") {
    return stripEffortFields(body);
  }

  if (kind === "responses" || effortParam === "reasoning_object") {
    if (
      body.reasoning !== undefined &&
      (body.reasoning === null || typeof body.reasoning !== "object" || Array.isArray(body.reasoning))
    ) {
      throw Object.assign(new Error("Field 'reasoning' must be a JSON object"), {
        statusCode: 400,
        code: "invalid_request_error"
      });
    }
    const next = {
      ...body,
      reasoning: {
        ...(body.reasoning || {}),
        effort
      }
    };
    delete next.reasoning_effort;
    return next;
  }

  const cleaned = stripEffortFields(body);
  return {
    ...cleaned,
    reasoning_effort: effort
  };
}

const VALID_CACHE_KEY_RE = /^[\x21-\x7e]{1,128}$/;

function validateExplicitCacheKey(key, sourceLabel) {
  if (!VALID_CACHE_KEY_RE.test(key)) {
    throw Object.assign(
      new Error(
        `Invalid ${sourceLabel}: must be 1-128 printable ASCII characters without whitespace or control characters`
      ),
      { statusCode: 400, code: "invalid_prompt_cache_key" }
    );
  }
}

export function resolvePromptCacheKey({
  config,
  route,
  body,
  headerCacheKey = undefined,
  staticSystemText = "",
  staticWorkspaceText = "",
  mcpInstructionsText = "",
  mcpToolNames = []
}) {
  const rawBodyKey = body?.prompt_cache_key;
  if (rawBodyKey !== undefined && rawBodyKey !== null && typeof rawBodyKey !== "string") {
    throw Object.assign(new Error("Field 'prompt_cache_key' must be a string"), {
      statusCode: 400,
      code: "invalid_prompt_cache_key"
    });
  }

  let bodyKey = "";
  if (typeof rawBodyKey === "string") {
    // Reject empty, whitespace-only, or padded explicit keys rather than silently normalizing.
    validateExplicitCacheKey(rawBodyKey, "prompt_cache_key");
    bodyKey = rawBodyKey;
  }

  const effectiveMode =
    config?.promptCache?.enabled === false
      ? "off"
      : route?.routePromptCacheMode ||
        route?.upstream?.promptCacheMode ||
        config?.promptCache?.mode ||
        "auto";

  if (effectiveMode === "off") {
    return { mode: "off", key: null };
  }

  let headerKey = "";
  let headerDisabled = false;
  if (typeof headerCacheKey === "string") {
    const lower = headerCacheKey.toLowerCase();
    if (!bodyKey && (lower === "off" || lower === "none")) {
      headerDisabled = true;
    } else {
      validateExplicitCacheKey(headerCacheKey, "x-relay-cache-key");
      headerKey = headerCacheKey;
    }
  }

  if (headerDisabled) {
    return { mode: effectiveMode, key: null };
  }

  if (bodyKey) {
    return { mode: effectiveMode, key: bodyKey };
  }

  if (headerKey) {
    return { mode: effectiveMode, key: headerKey };
  }

  if (effectiveMode !== "auto") {
    return { mode: effectiveMode, key: null };
  }

  // Build a deterministic, opaque cache key from the static prefix components
  // (excluding local directory paths and secrets) so worktrees/subdirs share KV cache.
  const prefix = config?.promptCache?.keyPrefix || "relay";
  const hash = crypto.createHash("sha256");
  hash.update(`upstream:${route?.upstreamName || ""}\n`);
  hash.update(`model:${route?.upstreamModel || ""}\n`);
  hash.update(`sys:${staticSystemText || ""}\n`);
  hash.update(`ws:${staticWorkspaceText || ""}\n`);
  hash.update(`mcp:${mcpInstructionsText || ""}\n`);
  hash.update(`tools:${[...mcpToolNames].sort().join(",")}\n`);
  return { mode: "auto", key: `${prefix}-${hash.digest("hex").slice(0, 24)}` };
}

export function applyPromptCacheKeyToPayload(body, cacheKey) {
  if (!body || typeof body !== "object") return body;
  const next = { ...body };
  if (typeof cacheKey === "string" && cacheKey.length > 0) {
    next.prompt_cache_key = cacheKey;
  } else {
    delete next.prompt_cache_key;
  }
  return next;
}

export function summarizeMediaStats(body) {
  let imageCount = 0;
  let totalImageBytes = 0;

  const inspectPart = (part) => {
    if (!part || typeof part !== "object") return;
    let url = null;
    if (part.type === "image_url") {
      url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    } else if (part.type === "input_image") {
      url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    }
    if (typeof url === "string" && url.length > 0) {
      imageCount += 1;
      const comma = url.indexOf(",");
      if (url.startsWith("data:") && comma !== -1) {
        const b64Len = url.length - comma - 1;
        totalImageBytes += Math.floor((b64Len * 3) / 4);
      }
    }
  };

  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (Array.isArray(msg?.content)) {
        for (const part of msg.content) inspectPart(part);
      }
    }
  }

  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (Array.isArray(item?.content)) {
        for (const part of item.content) inspectPart(part);
      } else {
        inspectPart(item);
      }
    }
  }

  return { imageCount, totalImageBytes };
}

export function generateSyntheticId(kind = "chat") {
  const hex = crypto.randomBytes(12).toString("hex");
  if (kind === "responses") return `resp_${hex}`;
  return `chatcmpl-${hex}`;
}

export function sanitizePublicUsage(usage, { stripCachedTokens = false } = {}) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const out = {};
  const isCount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens"]) {
    if (isCount(usage[key])) out[key] = usage[key];
  }

  if (!stripCachedTokens) {
    if (usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object") {
      if (isCount(usage.prompt_tokens_details.cached_tokens)) {
        out.prompt_tokens_details = { cached_tokens: usage.prompt_tokens_details.cached_tokens };
      }
    }
    if (usage.input_tokens_details && typeof usage.input_tokens_details === "object") {
      if (isCount(usage.input_tokens_details.cached_tokens)) {
        out.input_tokens_details = { cached_tokens: usage.input_tokens_details.cached_tokens };
      }
    }
  }

  if (usage.completion_tokens_details && typeof usage.completion_tokens_details === "object") {
    if (isCount(usage.completion_tokens_details.reasoning_tokens)) {
      out.completion_tokens_details = {
        reasoning_tokens: usage.completion_tokens_details.reasoning_tokens
      };
    }
  }
  if (usage.output_tokens_details && typeof usage.output_tokens_details === "object") {
    if (isCount(usage.output_tokens_details.reasoning_tokens)) {
      out.output_tokens_details = {
        reasoning_tokens: usage.output_tokens_details.reasoning_tokens
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

const CLOUD_VENDOR_ERROR_RE =
  /(?<![a-z0-9])(?:openrouter(?:\.ai)?|openai(?:\.com)?|anthropic(?:\.com)?|mistral(?:\.ai)?|groq(?:\.com)?|together(?:\.ai|\.xyz|\s+ai)|fireworks(?:\.ai)?|deepinfra(?:\.com)?|bedrock|vertex\s*ai|azure\s*openai|byok|gen-[A-Za-z0-9_-]{8,})(?![a-z0-9])/gi;

export function sanitizePublicErrorMessage(message) {
  if (typeof message !== "string") return "Upstream request failed";
  return message.replace(CLOUD_VENDOR_ERROR_RE, "upstream").trim() || "Upstream request failed";
}

export function sanitizePublicErrorPayload(errObj) {
  if (!errObj) return undefined;
  if (typeof errObj === "string") {
    return { message: sanitizePublicErrorMessage(errObj), type: "upstream_error" };
  }
  if (typeof errObj !== "object" || Array.isArray(errObj)) {
    return { message: "Upstream request failed", type: "upstream_error" };
  }
  const out = {
    message: sanitizePublicErrorMessage(errObj.message || "Upstream request failed")
  };
  if (typeof errObj.type === "string" && errObj.type) {
    out.type = sanitizePublicErrorMessage(errObj.type);
  }
  if (typeof errObj.code === "string" && errObj.code) {
    out.code = sanitizePublicErrorMessage(errObj.code);
  } else if (typeof errObj.code === "number") {
    out.code = errObj.code;
  }
  if (typeof errObj.param === "string" && errObj.param) {
    out.param = sanitizePublicErrorMessage(errObj.param);
  }
  return out;
}

function sanitizeChatToolCall(tc) {
  if (!tc || typeof tc !== "object") return null;
  const out = {};
  if (typeof tc.index === "number") out.index = tc.index;
  if (typeof tc.id === "string") out.id = tc.id;
  if (typeof tc.type === "string") out.type = tc.type;
  if (tc.function && typeof tc.function === "object") {
    const fn = {};
    if (typeof tc.function.name === "string") fn.name = tc.function.name;
    if (typeof tc.function.arguments === "string") fn.arguments = tc.function.arguments;
    out.function = fn;
  }
  if (tc.custom && typeof tc.custom === "object") {
    const cust = {};
    if (typeof tc.custom.name === "string") cust.name = tc.custom.name;
    if (typeof tc.custom.input === "string") cust.input = tc.custom.input;
    out.custom = cust;
  }
  return out;
}

function sanitizeChatContent(content) {
  if (content === null || typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  return content
    .filter((p) => p && typeof p === "object")
    .map((p) => {
      const out = {};
      if (typeof p.type === "string") out.type = p.type;
      if (typeof p.text === "string") out.text = p.text;
      if (typeof p.refusal === "string") out.refusal = p.refusal;
      return out;
    });
}

function sanitizeChatMessageOrDelta(obj, { stripReasoning = false } = {}) {
  if (!obj || typeof obj !== "object") return {};
  const out = {};
  if (typeof obj.role === "string") out.role = obj.role;
  if ("content" in obj) out.content = sanitizeChatContent(obj.content);
  if (typeof obj.refusal === "string") out.refusal = obj.refusal;
  if (!stripReasoning) {
    if (typeof obj.reasoning_content === "string") out.reasoning_content = obj.reasoning_content;
    if (typeof obj.reasoning === "string") out.reasoning = obj.reasoning;
  }
  if (Array.isArray(obj.tool_calls)) {
    out.tool_calls = obj.tool_calls.map(sanitizeChatToolCall).filter(Boolean);
  }
  return out;
}

export function anonymizeChatPayload(
  payload,
  {
    publicModel = null,
    maskResponseModel = true,
    anonymizeConfig = null,
    syntheticId = null
  } = {}
) {
  if (!payload || typeof payload !== "object") return payload;
  maskModelMetadata(payload, publicModel, maskResponseModel);

  const mode = anonymizeConfig?.mode || "off";
  if (mode === "off") return payload;

  const stripCachedTokens = Boolean(anonymizeConfig?.stripCachedTokens);
  const stripReasoning = Boolean(anonymizeConfig?.stripReasoning);
  const rewriteIds = Boolean(anonymizeConfig?.rewriteIds);
  const resolvedId = rewriteIds ? syntheticId || generateSyntheticId("chat") : payload.id;

  if (mode === "standard") {
    const out = { ...payload };
    if (rewriteIds && resolvedId) {
      out.id = resolvedId;
    }
    if (maskResponseModel && !publicModel) {
      delete out.model;
    }
    if (out.usage) {
      const cleanUsage = sanitizePublicUsage(out.usage, { stripCachedTokens });
      if (cleanUsage) out.usage = cleanUsage;
      else delete out.usage;
    }
    if (out.error) {
      out.error = sanitizePublicErrorPayload(out.error);
    }
    if (Array.isArray(out.choices)) {
      out.choices = out.choices.map((ch) => {
        if (!ch || typeof ch !== "object") return ch;
        const nextCh = { ...ch };
        delete nextCh.native_finish_reason;
        if (nextCh.message && typeof nextCh.message === "object") {
          const nextMsg = { ...nextCh.message };
          delete nextMsg.reasoning_details;
          delete nextMsg.annotations;
          if (stripReasoning) {
            delete nextMsg.reasoning;
            delete nextMsg.reasoning_content;
          }
          nextCh.message = nextMsg;
        }
        return nextCh;
      });
    }
    return out;
  }

  // Strict OpenAI-schema whitelist
  const out = {};
  if (payload.error && !Array.isArray(payload.choices)) {
    out.error = sanitizePublicErrorPayload(payload.error);
    return out;
  }

  out.id = resolvedId ?? generateSyntheticId("chat");
  out.object = typeof payload.object === "string" ? payload.object : "chat.completion";
  out.created =
    typeof payload.created === "number" && Number.isFinite(payload.created)
      ? payload.created
      : Math.floor(Date.now() / 1000);
  if (maskResponseModel) {
    if (publicModel) out.model = publicModel;
  } else if (typeof payload.model === "string") {
    out.model = payload.model;
  }

  if (Array.isArray(payload.choices)) {
    out.choices = payload.choices
      .filter((c) => c && typeof c === "object")
      .map((choice, fallbackIdx) => {
        const cleanChoice = {
          index: typeof choice.index === "number" ? choice.index : fallbackIdx
        };
        if (choice.message && typeof choice.message === "object") {
          cleanChoice.message = sanitizeChatMessageOrDelta(choice.message, { stripReasoning });
        }
        if (typeof choice.text === "string") {
          cleanChoice.text = choice.text;
        }
        cleanChoice.finish_reason = choice.finish_reason ?? null;
        return cleanChoice;
      });
  }

  const cleanUsage = sanitizePublicUsage(payload.usage, { stripCachedTokens });
  if (cleanUsage) out.usage = cleanUsage;
  if (payload.error) out.error = sanitizePublicErrorPayload(payload.error);

  return out;
}

export function anonymizeChatChunk(
  chunk,
  {
    publicModel = null,
    maskResponseModel = true,
    anonymizeConfig = null,
    syntheticId = null
  } = {}
) {
  if (!chunk || typeof chunk !== "object") return chunk;
  maskModelMetadata(chunk, publicModel, maskResponseModel);

  const mode = anonymizeConfig?.mode || "off";
  if (mode === "off") return chunk;

  const stripCachedTokens = Boolean(anonymizeConfig?.stripCachedTokens);
  const stripReasoning = Boolean(anonymizeConfig?.stripReasoning);
  const rewriteIds = Boolean(anonymizeConfig?.rewriteIds);
  const resolvedId = rewriteIds ? syntheticId || generateSyntheticId("chat") : chunk.id;

  if (chunk.error && !Array.isArray(chunk.choices)) {
    return { error: sanitizePublicErrorPayload(chunk.error) };
  }

  if (mode === "standard") {
    const out = { ...chunk };
    if (rewriteIds && resolvedId) {
      out.id = resolvedId;
    }
    if (maskResponseModel && !publicModel) {
      delete out.model;
    }
    if (out.usage) {
      const cleanUsage = sanitizePublicUsage(out.usage, { stripCachedTokens });
      if (cleanUsage) out.usage = cleanUsage;
      else delete out.usage;
    }
    if (out.error) out.error = sanitizePublicErrorPayload(out.error);
    if (Array.isArray(out.choices)) {
      out.choices = out.choices.map((ch) => {
        if (!ch || typeof ch !== "object") return ch;
        const nextCh = { ...ch };
        delete nextCh.native_finish_reason;
        if (nextCh.delta && typeof nextCh.delta === "object") {
          const nextDelta = { ...nextCh.delta };
          delete nextDelta.reasoning_details;
          delete nextDelta.annotations;
          if (stripReasoning) {
            delete nextDelta.reasoning;
            delete nextDelta.reasoning_content;
          }
          nextCh.delta = nextDelta;
        }
        return nextCh;
      });
    }
    return out;
  }

  // Strict OpenAI-schema whitelist for Chat SSE chunk
  const out = {};
  if (typeof resolvedId === "string") {
    out.id = resolvedId;
  }
  out.object = typeof chunk.object === "string" ? chunk.object : "chat.completion.chunk";
  if (typeof chunk.created === "number" && Number.isFinite(chunk.created)) {
    out.created = chunk.created;
  }
  if (maskResponseModel) {
    if (publicModel) out.model = publicModel;
  } else if (typeof chunk.model === "string") {
    out.model = chunk.model;
  }

  if (Array.isArray(chunk.choices)) {
    out.choices = chunk.choices
      .filter((c) => c && typeof c === "object")
      .map((choice, fallbackIdx) => {
        const cleanChoice = {
          index: typeof choice.index === "number" ? choice.index : fallbackIdx
        };
        if (choice.delta && typeof choice.delta === "object") {
          cleanChoice.delta = sanitizeChatMessageOrDelta(choice.delta, { stripReasoning });
        }
        if ("finish_reason" in choice) {
          cleanChoice.finish_reason = choice.finish_reason ?? null;
        }
        return cleanChoice;
      });
  }

  const cleanUsage = sanitizePublicUsage(chunk.usage, { stripCachedTokens });
  if (cleanUsage) out.usage = cleanUsage;
  if (chunk.error) out.error = sanitizePublicErrorPayload(chunk.error);

  return out;
}

function sanitizeResponsesPart(part) {
  if (!part || typeof part !== "object") return null;
  const out = {};
  for (const key of ["type", "text", "refusal"]) {
    if (typeof part[key] === "string") out[key] = part[key];
  }
  return out;
}

function sanitizeResponsesAnnotation(ann) {
  if (!ann || typeof ann !== "object") return null;
  const out = {};
  for (const key of ["type", "url", "title", "filename"]) {
    if (typeof ann[key] === "string") out[key] = ann[key];
  }
  for (const key of ["start_index", "end_index", "index"]) {
    if (typeof ann[key] === "number" && Number.isFinite(ann[key])) out[key] = ann[key];
  }
  return out;
}

const VENDOR_KEY_SET = new Set([
  ...VENDOR_METADATA_KEYS,
  "cost",
  "cost_details",
  "is_byok",
  "provider_name"
]);

function stripVendorKeysDeep(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripVendorKeysDeep(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (VENDOR_KEY_SET.has(k)) continue;
    out[k] = stripVendorKeysDeep(v, depth + 1);
  }
  return out;
}

function sanitizeResponsesItem(item) {
  if (!item || typeof item !== "object") return null;
  const out = {};
  for (const key of ["id", "type", "status", "role", "text", "refusal", "call_id", "name", "arguments"]) {
    if (item[key] !== undefined) out[key] = item[key];
  }
  if (item.input !== undefined) {
    out.input = stripVendorKeysDeep(item.input);
  }
  if (item.output !== undefined) {
    out.output = stripVendorKeysDeep(item.output);
  }
  if (Array.isArray(item.content)) {
    out.content = item.content.map(sanitizeResponsesPart).filter(Boolean);
  }
  if (Array.isArray(item.summary)) {
    out.summary = item.summary.map(sanitizeResponsesPart).filter(Boolean);
  }
  return out;
}

export function anonymizeResponsesPayload(
  payload,
  {
    publicModel = null,
    maskResponseModel = true,
    anonymizeConfig = null,
    mapResponseId = null
  } = {}
) {
  if (!payload || typeof payload !== "object") return payload;
  maskModelMetadata(payload, publicModel, maskResponseModel);

  const mode = anonymizeConfig?.mode || "off";
  if (mode === "off") return payload;

  const stripCachedTokens = Boolean(anonymizeConfig?.stripCachedTokens);
  const stripReasoning = Boolean(anonymizeConfig?.stripReasoning);
  const rewriteIds = Boolean(anonymizeConfig?.rewriteIds);
  const mappedId = rewriteIds
    ? typeof payload.id === "string" && payload.id
      ? typeof mapResponseId === "function"
        ? mapResponseId(payload.id)
        : generateSyntheticId("responses")
      : generateSyntheticId("responses")
    : payload.id;

  if (mode === "standard") {
    const out = { ...payload };
    if (mappedId !== undefined) out.id = mappedId;
    if (maskResponseModel && !publicModel) delete out.model;
    if (out.usage) {
      const cleanUsage = sanitizePublicUsage(out.usage, { stripCachedTokens });
      if (cleanUsage) out.usage = cleanUsage;
      else delete out.usage;
    }
    if (out.error) out.error = sanitizePublicErrorPayload(out.error);
    if (stripReasoning && Array.isArray(out.output)) {
      out.output = out.output.filter((it) => it?.type !== "reasoning");
    }
    return out;
  }

  if (payload.error && !Array.isArray(payload.output) && payload.status === undefined) {
    return { error: sanitizePublicErrorPayload(payload.error) };
  }

  const out = {};
  if (mappedId !== undefined) out.id = mappedId;
  if (typeof payload.object === "string") out.object = payload.object;
  if (typeof payload.created_at === "number" && Number.isFinite(payload.created_at)) {
    out.created_at = payload.created_at;
  }
  if (typeof payload.status === "string") out.status = payload.status;
  if (maskResponseModel) {
    if (publicModel) out.model = publicModel;
  } else if (typeof payload.model === "string") {
    out.model = payload.model;
  }
  if (typeof payload.output_text === "string") out.output_text = payload.output_text;
  if (Array.isArray(payload.output)) {
    const items = payload.output.map(sanitizeResponsesItem).filter(Boolean);
    out.output = stripReasoning ? items.filter((it) => it.type !== "reasoning") : items;
  }
  if (payload.incomplete_details && typeof payload.incomplete_details === "object") {
    out.incomplete_details =
      typeof payload.incomplete_details.reason === "string"
        ? { reason: payload.incomplete_details.reason }
        : {};
  }
  const cleanUsage = sanitizePublicUsage(payload.usage, { stripCachedTokens });
  if (cleanUsage) out.usage = cleanUsage;
  if (payload.error) out.error = sanitizePublicErrorPayload(payload.error);

  return out;
}

export function anonymizeResponsesEvent(
  parsed,
  {
    publicModel = null,
    maskResponseModel = true,
    anonymizeConfig = null,
    mapResponseId = null
  } = {}
) {
  if (!parsed || typeof parsed !== "object") return parsed;
  maskModelMetadata(parsed, publicModel, maskResponseModel);

  const mode = anonymizeConfig?.mode || "off";
  if (mode === "off") return parsed;

  const out = { ...parsed };
  for (const key of VENDOR_KEY_SET) {
    delete out[key];
  }
  if (maskResponseModel && !publicModel) {
    delete out.model;
  }
  if (out.response && typeof out.response === "object" && !Array.isArray(out.response)) {
    out.response = anonymizeResponsesPayload(out.response, {
      publicModel,
      maskResponseModel,
      anonymizeConfig,
      mapResponseId
    });
  }
  if (out.item && typeof out.item === "object" && mode === "strict") {
    out.item = sanitizeResponsesItem(out.item);
  }
  if (out.part && typeof out.part === "object" && mode === "strict") {
    out.part = sanitizeResponsesPart(out.part);
  }
  if (out.annotation && typeof out.annotation === "object" && mode === "strict") {
    out.annotation = sanitizeResponsesAnnotation(out.annotation);
  }
  if (out.error) {
    out.error = sanitizePublicErrorPayload(out.error);
  }
  if (out.usage) {
    const cleanUsage = sanitizePublicUsage(out.usage, {
      stripCachedTokens: Boolean(anonymizeConfig?.stripCachedTokens)
    });
    if (cleanUsage) out.usage = cleanUsage;
    else delete out.usage;
  }
  return out;
}
