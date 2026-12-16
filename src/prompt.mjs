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
  "x_groq"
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
