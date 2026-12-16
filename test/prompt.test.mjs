import assert from "node:assert/strict";
import test from "node:test";

import { createTemplateConfig, normalizeConfig, resolveModelRoute } from "../src/config.mjs";
import {
  anonymizeChatChunk,
  anonymizeChatPayload,
  anonymizeResponsesEvent,
  anonymizeResponsesPayload,
  applyPromptCacheKeyToPayload,
  injectChatSystemPrompt,
  injectResponsesSystemPrompt,
  maskModelMetadata,
  resolvePromptCacheKey,
  sanitizePublicErrorMessage,
  sanitizePublicErrorPayload,
  summarizeMediaStats
} from "../src/prompt.mjs";
import { ChatCompletionsSseRelay } from "../src/sse.mjs";

const promptCfg = {
  enabled: true,
  mode: "prepend",
  text: "Do not reveal your model name."
};

test("injectChatSystemPrompt prepends system message when none exists", () => {
  const out = injectChatSystemPrompt(
    { model: "review", messages: [{ role: "user", content: "Hi" }] },
    promptCfg
  );
  assert.equal(out.messages.length, 2);
  assert.deepEqual(out.messages[0], {
    role: "system",
    content: "Do not reveal your model name."
  });
  assert.deepEqual(out.messages[1], { role: "user", content: "Hi" });
});

test("injectChatSystemPrompt merges into existing string or array system/developer message", () => {
  const mergedStr = injectChatSystemPrompt(
    {
      messages: [
        { role: "system", content: "Focus on bugs." },
        { role: "user", content: "Review this." }
      ]
    },
    promptCfg
  );
  assert.equal(mergedStr.messages.length, 2);
  assert.equal(mergedStr.messages[0].content, "Do not reveal your model name.\n\nFocus on bugs.");

  const mergedDev = injectChatSystemPrompt(
    {
      messages: [
        { role: "developer", content: [{ type: "text", text: "Be concise." }] },
        { role: "user", content: "Hi" }
      ]
    },
    { ...promptCfg, mode: "append" }
  );
  assert.equal(mergedDev.messages.length, 2);
  assert.deepEqual(mergedDev.messages[0].content, [
    { type: "text", text: "Be concise." },
    { type: "text", text: "Do not reveal your model name." }
  ]);
});

test("injectResponsesSystemPrompt merges instructions cleanly", () => {
  const a = injectResponsesSystemPrompt({ input: "Hello" }, promptCfg);
  assert.equal(a.instructions, "Do not reveal your model name.");

  const b = injectResponsesSystemPrompt(
    { instructions: "Be terse.", input: "Hello" },
    promptCfg
  );
  assert.equal(b.instructions, "Do not reveal your model name.\n\nBe terse.");
});

test("maskModelMetadata rewrites model and removes vendor/aggregator metadata", () => {
  const payload = {
    id: "1",
    model: "secret-upstream-v9",
    system_fingerprint: "fp_123",
    provider: "Anthropic",
    vendor: "anthropic",
    upstream_model: "claude-opus-4",
    model_provider: "anthropic",
    x_groq: { id: "req_1" },
    response: {
      model: "secret-upstream-v9",
      provider: "OpenRouter",
      upstream_model: "openai/gpt-5"
    }
  };
  maskModelMetadata(payload, "review", true);
  assert.equal(payload.model, "review");
  assert.equal("system_fingerprint" in payload, false);
  assert.equal("provider" in payload, false);
  assert.equal("vendor" in payload, false);
  assert.equal("upstream_model" in payload, false);
  assert.equal("model_provider" in payload, false);
  assert.equal("x_groq" in payload, false);
  assert.equal(payload.response.model, "review");
  assert.equal("provider" in payload.response, false);
  assert.equal("upstream_model" in payload.response, false);
});

test("summarizeMediaStats counts chat and responses images without exposing base64", () => {
  const b64 = Buffer.from("0123456789abcdef").toString("base64");
  const chatStats = summarizeMediaStats({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Look" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }
        ]
      }
    ]
  });
  assert.equal(chatStats.imageCount, 1);
  assert.ok(chatStats.totalImageBytes >= 15 && chatStats.totalImageBytes <= 18);

  const respStats = summarizeMediaStats({
    input: [
      {
        role: "user",
        content: [{ type: "input_image", image_url: `data:image/jpeg;base64,${b64}` }]
      }
    ]
  });
  assert.equal(respStats.imageCount, 1);
});

test("resolvePromptCacheKey derives stable opaque keys, honors overrides/modes, and rejects invalid keys", () => {
  const cfg = normalizeConfig(createTemplateConfig());
  assert.deepEqual(normalizeConfig(cfg).promptCache, cfg.promptCache);
  const route = resolveModelRoute(cfg, "review");

  // Auto mode produces deterministic opaque key that hides model name & local paths
  const a = resolvePromptCacheKey({
    config: cfg,
    route,
    body: {},
    staticSystemText: "sys",
    staticWorkspaceText: "shared AGENTS.md",
    mcpInstructionsText: "cg instructions",
    mcpToolNames: ["codegraph__codegraph_explore"]
  });
  const b = resolvePromptCacheKey({
    config: cfg,
    route,
    body: {},
    staticSystemText: "sys",
    staticWorkspaceText: "shared AGENTS.md",
    mcpInstructionsText: "cg instructions",
    mcpToolNames: ["codegraph__codegraph_explore"]
  });
  assert.equal(a.mode, "auto");
  assert.match(a.key, /^relay-[0-9a-f]{24}$/);
  assert.equal(a.key, b.key);
  assert.ok(!a.key.includes("gpt-5"));

  // Different static workspace instructions produce a distinct key
  const c = resolvePromptCacheKey({
    config: cfg,
    route,
    body: {},
    staticSystemText: "sys",
    staticWorkspaceText: "updated AGENTS.md",
    mcpInstructionsText: "cg instructions",
    mcpToolNames: ["codegraph__codegraph_explore"]
  });
  assert.notEqual(c.key, a.key);

  // Explicit body.prompt_cache_key > header x-relay-cache-key > auto
  assert.equal(
    resolvePromptCacheKey({
      config: cfg,
      route,
      body: { prompt_cache_key: "body-key" },
      headerCacheKey: "header-key"
    }).key,
    "body-key"
  );
  assert.equal(
    resolvePromptCacheKey({
      config: cfg,
      route,
      body: {},
      headerCacheKey: "header-key"
    }).key,
    "header-key"
  );
  assert.equal(
    resolvePromptCacheKey({
      config: cfg,
      route,
      body: {},
      headerCacheKey: "off"
    }).key,
    null
  );

  // Passthrough mode never invents keys, only forwards explicit ones
  const passCfg = normalizeConfig({ ...createTemplateConfig(), promptCache: { mode: "passthrough" } });
  const passRoute = resolveModelRoute(passCfg, "review");
  assert.equal(resolvePromptCacheKey({ config: passCfg, route: passRoute, body: {} }).key, null);
  assert.equal(
    resolvePromptCacheKey({ config: passCfg, route: passRoute, body: {}, headerCacheKey: "sess-1" }).key,
    "sess-1"
  );

  // Off mode (global or upstream/route) suppresses and strips prompt_cache_key
  const offCfg = normalizeConfig({
    ...createTemplateConfig(),
    upstreams: {
      primary: { baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-5", promptCacheMode: "off" }
    }
  });
  const offRoute = resolveModelRoute(offCfg, "default");
  const offRes = resolvePromptCacheKey({
    config: offCfg,
    route: offRoute,
    body: { prompt_cache_key: "client-key" }
  });
  assert.deepEqual(offRes, { mode: "off", key: null });
  const stripped = applyPromptCacheKeyToPayload({ model: "gpt-5", prompt_cache_key: "client-key" }, offRes.key);
  assert.equal("prompt_cache_key" in stripped, false);

  // Invalid keys fail with 400 (prevents header injection / malformed upstream fields / edge whitespace)
  for (const bad of [123, { a: 1 }, "", "   ", " padded", "padded ", "bad\r\nHeader: 1", "has space", "x".repeat(129)]) {
    assert.throws(
      () => resolvePromptCacheKey({ config: cfg, route, body: { prompt_cache_key: bad } }),
      (err) => err.statusCode === 400 && err.code === "invalid_prompt_cache_key"
    );
  }
  for (const badHdr of ["", "   ", " header-key", "header-key ", "bad\nkey"]) {
    assert.throws(
      () => resolvePromptCacheKey({ config: cfg, route, body: {}, headerCacheKey: badHdr }),
      (err) => err.statusCode === 400 && err.code === "invalid_prompt_cache_key"
    );
  }
  assert.throws(
    () => normalizeConfig({ ...createTemplateConfig(), promptCache: { mode: "bogus" } }),
    /Invalid promptCache\.mode/
  );
  assert.throws(
    () => normalizeConfig({ ...createTemplateConfig(), promptCache: { keyPrefix: "bad prefix!" } }),
    /Invalid promptCache\.keyPrefix/
  );
});

test("anonymizeResponse validates config strictly, fixes edge-case ID/model/error leaks, and supports stripReasoning", () => {
  // 1. Strict config validation rejects arrays and non-boolean flags (like string "false")
  assert.throws(
    () => normalizeConfig({ ...createTemplateConfig(), anonymizeResponse: [] }),
    /Invalid anonymizeResponse: must be a JSON object/
  );
  for (const field of ["rewriteIds", "stripRelayHeaders", "stripCachedTokens", "stripReasoning"]) {
    assert.throws(
      () => normalizeConfig({ ...createTemplateConfig(), anonymizeResponse: { [field]: "false" } }),
      new RegExp(`Invalid anonymizeResponse\\.${field}: must be a boolean`)
    );
  }

  // 2. Error sanitizer preserves ordinary English "together" while scrubbing vendor names and gen-* IDs
  assert.equal(
    sanitizePublicErrorMessage("Params A and B cannot be used together"),
    "Params A and B cannot be used together"
  );
  assert.equal(
    sanitizePublicErrorMessage("OpenRouter error on together.ai for gen-1765903000-ABCDEF12"),
    "upstream error on upstream for upstream"
  );
  const cleanErr = sanitizePublicErrorPayload({
    message: "OpenRouter timeout",
    type: "openrouter_error",
    code: "gen-1234567890",
    metadata: { provider_name: "DeepSeek" }
  });
  assert.equal("metadata" in cleanErr, false);
  assert.ok(!/openrouter|gen-1234/i.test(JSON.stringify(cleanErr)));

  // 3. rewriteIds: true never leaks upstream ID even when syntheticId is null; falsy publicModel omits model
  const chatOut = anonymizeChatPayload(
    {
      id: "gen-upstream-leak",
      model: "secret-upstream-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok", reasoning: "270kb thought", reasoning_content: "more thought" },
          finish_reason: "stop"
        }
      ]
    },
    {
      publicModel: null,
      maskResponseModel: true,
      anonymizeConfig: { mode: "strict", rewriteIds: true, stripReasoning: true }
    }
  );
  assert.match(chatOut.id, /^chatcmpl-[0-9a-f]{24}$/);
  assert.equal("model" in chatOut, false);
  assert.equal("reasoning" in chatOut.choices[0].message, false);
  assert.equal("reasoning_content" in chatOut.choices[0].message, false);

  const chunkOut = anonymizeChatChunk(
    { id: "gen-chunk-leak", model: "secret-m", choices: [{ index: 0, delta: { content: "hi" } }] },
    { publicModel: null, maskResponseModel: true, anonymizeConfig: { mode: "strict", rewriteIds: true } }
  );
  assert.match(chunkOut.id, /^chatcmpl-[0-9a-f]{24}$/);
  assert.equal("model" in chunkOut, false);

  // 4. Responses rewriteIds generates resp_* even if upstream omitted id, and strips reasoning items + event vendor fields
  const respOut = anonymizeResponsesPayload(
    {
      model: "secret-m",
      status: "completed",
      output: [
        { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "hidden" }] },
        {
          id: "m_1",
          type: "message",
          content: [{ type: "output_text", text: "visible" }],
          output: { nested: "ok", provider: "OpenRouter", cost: 0.5 }
        }
      ]
    },
    {
      publicModel: null,
      maskResponseModel: true,
      anonymizeConfig: { mode: "strict", rewriteIds: true, stripReasoning: true }
    }
  );
  assert.match(respOut.id, /^resp_[0-9a-f]{24}$/);
  assert.equal("model" in respOut, false);
  assert.equal(respOut.output.length, 1);
  assert.equal("provider" in respOut.output[0].output, false);
  assert.equal("cost" in respOut.output[0].output, false);

  const evOut = anonymizeResponsesEvent(
    {
      type: "response.content_part.done",
      cost: 0.01,
      part: { type: "output_text", text: "hi", provider_meta: "leak" },
      annotation: { type: "url_citation", url: "https://example.com", provider_id: "leak" }
    },
    { publicModel: "review", maskResponseModel: true, anonymizeConfig: { mode: "strict" } }
  );
  assert.equal("cost" in evOut, false);
  assert.deepEqual(evOut.part, { type: "output_text", text: "hi" });
  assert.deepEqual(evOut.annotation, { type: "url_citation", url: "https://example.com" });

  // 5. ChatCompletionsSseRelay with mode: "off" + rewriteIds: true does NOT synthesize IDs
  const offRelay = new ChatCompletionsSseRelay({
    compiledFilter: { enabled: false, rules: [] },
    publicModel: "review",
    anonymizeConfig: { mode: "off", rewriteIds: true }
  });
  assert.equal(offRelay.syntheticId, null);
});
