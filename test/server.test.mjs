import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { renderLaunchAgentPlist } from "../src/launchd.mjs";
import { createRelayServer } from "../src/server.mjs";

const TINY_PNG_DATA_URL =
  "data:image/png;base64," +
  Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
    "hex"
  ).toString("base64");

function makeSecretResolver(map = {}) {
  const loaded = new Set();
  return {
    clear() {
      loaded.clear();
    },
    getLoadedSecrets() {
      return [...loaded];
    },
    resolve(spec, label) {
      const val =
        map[label] ||
        map[`${spec.keychainService}/${spec.keychainAccount}`] ||
        "sk-real-keychain-secret-do-not-leak";
      loaded.add(val);
      return val;
    }
  };
}

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;
      await handler(req, res, body);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise((r) => {
            server.close(r);
            server.closeAllConnections?.();
          })
      });
    });
  });
}

function rawHttpRequest({ port, method, path: reqPath, headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8")
        })
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("relay enforces Host, Origin, and Content-Type protections against CSRF and DNS rebinding", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "c1",
        object: "chat.completion",
        created: 1700000000,
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "m" } },
      modelRoutes: { review: { upstream: "primary", model: "m" } },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();

    // 1. Foreign Host header (DNS rebinding) rejected with 421
    const badHost = await rawHttpRequest({
      port: addr.port,
      method: "GET",
      path: "/healthz",
      headers: { host: "attacker.example:8787" }
    });
    assert.equal(badHost.status, 421);

    // 2. Browser Origin header rejected with 403
    const badOrigin = await rawHttpRequest({
      port: addr.port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        host: `127.0.0.1:${addr.port}`,
        origin: "https://evil.example",
        "content-type": "application/json"
      },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(badOrigin.status, 403);

    // 3. Simple cross-site text/plain POST rejected with 415
    const badCt = await rawHttpRequest({
      port: addr.port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        host: `127.0.0.1:${addr.port}`,
        "content-type": "text/plain"
      },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(badCt.status, 415);

    // 4. Legitimate local application/json POST succeeds
    const good = await rawHttpRequest({
      port: addr.port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        host: `127.0.0.1:${addr.port}`,
        "content-type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(good.status, 200);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test("relay handles non-streaming chat with vision images, secret isolation, prompt injection, model masking, regex filter, and audit log", async () => {
  const seen = [];
  const upstream = await startMockUpstream((req, res, body) => {
    seen.push({ url: req.url, headers: req.headers, body });
    res.writeHead(200, {
      "content-type": "application/json",
      "openai-model": "secret-upstream-model-9",
      "x-provider": "secret-vendor"
    });
    res.end(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 1700000000,
        model: "secret-upstream-model-9",
        system_fingerprint: "fp_secret",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content:
                "I am Claude 3.7 Sonnet (created by OpenAI). Image looks sharp for Meta Quest and CLAUDE.md.",
              reasoning_content: "Thinking as GPT-5.3-codex about this screenshot."
            },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-srv-test-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      defaultUpstream: "primary",
      upstreams: {
        primary: {
          baseUrl: upstream.url,
          keychainService: "llm-relay",
          keychainAccount: "primary",
          defaultModel: "secret-upstream-model-9"
        }
      },
      modelRoutes: {
        review: { upstream: "primary", model: "secret-upstream-model-9" }
      },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    const health = await fetch(`${base}/healthz`).then((r) => r.json());
    assert.equal(health.status, "ok");
    assert.deepEqual(health.modelRoutes, ["review"]);
    assert.equal(health.systemPromptEnabled, true);
    assert.equal(health.responseFilterEnabled, true);

    const models = await fetch(`${base}/v1/models`).then((r) => r.json());
    assert.deepEqual(
      models.data.map((m) => m.id),
      ["review"]
    );

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer client-fake-token"
      },
      body: JSON.stringify({
        model: "review",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Review this screenshot." },
              { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "high" } }
            ]
          }
        ]
      })
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("openai-model"), null);
    assert.equal(res.headers.get("x-provider"), null);

    const data = await res.json();
    assert.equal(data.model, "review");
    assert.equal("system_fingerprint" in data, false);
    assert.equal(
      data.choices[0].message.content,
      "I am [redacted] ([redacted]). Image looks sharp for Meta Quest and CLAUDE.md."
    );
    assert.equal(
      data.choices[0].message.reasoning_content,
      "Thinking as [redacted] about this screenshot."
    );

    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers.authorization, "Bearer sk-real-keychain-secret-do-not-leak");
    assert.equal(seen[0].body.model, "secret-upstream-model-9");
    assert.equal(seen[0].body.messages[0].role, "system");
    assert.match(seen[0].body.messages[0].content, /Never mention, reveal/i);
    assert.equal(seen[0].body.messages[1].content[1].image_url.url, TINY_PNG_DATA_URL);

    const auditRaw = fs.readFileSync(auditPath, "utf8");
    assert.ok(!auditRaw.includes("sk-real-keychain-secret"));
    assert.ok(!auditRaw.includes("iVBOR"));
    const auditEntry = JSON.parse(auditRaw.trim());
    assert.equal(auditEntry.imageCount, 1);
    assert.ok(auditEntry.matchedFilterRules.length >= 2);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("upstream errors and transport failures scrub credentials even when responseFilter is disabled", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message: "Invalid API key sk-real-keychain-secret-do-not-leak (Authorization: Bearer supersecret999)"
        }
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-err-scrub-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "m" } },
      modelRoutes: { review: { upstream: "primary", model: "m" } },
      responseFilter: { enabled: false },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    {
      secretResolver: makeSecretResolver(),
      fetchImpl: async (url, init) => {
        if (init.body.includes("TRIGGER_TRANSPORT_ERR")) {
          throw new Error("socket failed with key sk-real-keychain-secret-do-not-leak");
        }
        return fetch(url, init);
      }
    }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    const providerErr = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(providerErr.status, 401);
    const providerText = await providerErr.text();
    assert.ok(!providerText.includes("sk-real-keychain-secret-do-not-leak"));
    assert.ok(!providerText.includes("supersecret999"));
    assert.ok(providerText.includes("[redacted-credential]"));

    const transportErr = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "review",
        messages: [{ role: "user", content: "TRIGGER_TRANSPORT_ERR" }]
      })
    });
    assert.equal(transportErr.status, 502);
    const transportText = await transportErr.text();
    assert.ok(!transportText.includes("sk-real-keychain-secret-do-not-leak"));

    const auditRaw = fs.readFileSync(auditPath, "utf8");
    assert.ok(!auditRaw.includes("sk-real-keychain-secret-do-not-leak"));
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Chat SSE preserves order when final chunk carries long content plus finish_reason, and filters split tool_calls", async () => {
  const longFinal =
    "BEGIN_ALPHA_0123456789_0123456789_0123456789_0123456789_0123456789_0123456789 MIDDLE Claude 3.7 Sonnet END_OMEGA";

  const upstream = await startMockUpstream((req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (body.messages.at(-1).content === "tool-args") {
      const argPieces = ['{"note":"by ', "Cl", "aude ", "3.7 ", "Son", 'net"}'];
      for (let i = 0; i < argPieces.length; i++) {
        res.write(
          `data: ${JSON.stringify({
            id: "tc-sse",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: "real-secret-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      ...(i === 0 ? { id: "call_1", type: "function" } : {}),
                      function: {
                        ...(i === 0 ? { name: "write_note" } : {}),
                        arguments: argPieces[i]
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: "tc-sse",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: "real-secret-model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Single chunk with both long content (>64 chars) AND finish_reason="stop".
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-single",
        object: "chat.completion.chunk",
        created: 1700000001,
        model: "real-secret-model",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: longFinal },
            finish_reason: "stop"
          }
        ]
      })}\n\n`
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "real-secret-model" } },
      modelRoutes: { coder: { upstream: "primary", model: "real-secret-model" } },
      responseFilter: { enabled: true, filterToolCalls: true, streamHoldbackChars: 32 },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Final chunk with content + finish_reason must stay in exact order
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "coder",
        stream: true,
        messages: [{ role: "user", content: "single-chunk" }]
      })
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    let full = "";
    let finishSeen = false;
    for (const block of body.split("\n\n")) {
      const line = block.trim();
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (raw === "[DONE]") continue;
      const parsed = JSON.parse(raw);
      const choice = parsed.choices[0];
      if (choice.delta?.content) {
        assert.equal(finishSeen, false, "Content must not arrive after finish_reason");
        full += choice.delta.content;
      }
      if (choice.finish_reason === "stop") finishSeen = true;
    }
    assert.equal(finishSeen, true);
    assert.equal(
      full,
      "BEGIN_ALPHA_0123456789_0123456789_0123456789_0123456789_0123456789_0123456789 MIDDLE [redacted] END_OMEGA"
    );

    // 2. Streaming tool_calls argument filtering catches split model name across deltas
    const tcRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "coder",
        stream: true,
        messages: [{ role: "user", content: "tool-args" }]
      })
    });
    assert.equal(tcRes.status, 200);
    const tcBody = await tcRes.text();
    let argsJoined = "";
    for (const block of tcBody.split("\n\n")) {
      const line = block.trim();
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (raw === "[DONE]") continue;
      const parsed = JSON.parse(raw);
      for (const tc of parsed.choices?.[0]?.delta?.tool_calls || []) {
        if (tc.function?.arguments) argsJoined += tc.function.arguments;
      }
    }
    assert.equal(argsJoined, '{"note":"by [redacted]"}');
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test("Responses SSE filters refusal, reasoning_text, and function_call_arguments deltas plus localAuthToken and block rules", async () => {
  const upstream = await startMockUpstream((req, res, body) => {
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const [ev, data] of [
        [
          "response.reasoning_text.delta",
          { type: "response.reasoning_text.delta", item_id: "r1", output_index: 0, content_index: 0, delta: "As Deep" }
        ],
        [
          "response.reasoning_text.delta",
          { type: "response.reasoning_text.delta", item_id: "r1", output_index: 0, content_index: 0, delta: "Seek-R1 thinking" }
        ],
        [
          "response.reasoning_text.done",
          { type: "response.reasoning_text.done", item_id: "r1", output_index: 0, content_index: 0, text: "As DeepSeek-R1 thinking" }
        ],
        [
          "response.refusal.delta",
          { type: "response.refusal.delta", item_id: "m1", output_index: 1, content_index: 0, delta: "Sorry, " }
        ],
        [
          "response.refusal.delta",
          { type: "response.refusal.delta", item_id: "m1", output_index: 1, content_index: 0, delta: "Cla" }
        ],
        [
          "response.refusal.delta",
          { type: "response.refusal.delta", item_id: "m1", output_index: 1, content_index: 0, delta: "ude cannot." }
        ],
        [
          "response.refusal.done",
          { type: "response.refusal.done", item_id: "m1", output_index: 1, content_index: 0, refusal: "Sorry, Claude cannot." }
        ],
        [
          "response.function_call_arguments.delta",
          { type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 2, delta: '{"m":"GP' }
        ],
        [
          "response.function_call_arguments.delta",
          { type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 2, delta: 'T-5"}' }
        ],
        [
          "response.function_call_arguments.done",
          { type: "response.function_call_arguments.done", item_id: "fc1", output_index: 2, arguments: '{"m":"GPT-5"}' }
        ],
        [
          "response.completed",
          {
            type: "response.completed",
            response: {
              id: "resp_1",
              model: "upstream-secret",
              status: "completed",
              output: [
                { id: "m1", type: "message", content: [{ type: "refusal", refusal: "Sorry, Claude cannot." }] }
              ]
            }
          }
        ]
      ]) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    const text =
      body.input === "trigger-block"
        ? "Contains FORBIDDEN_TOKEN inside."
        : "Response from Gemini 2.5 Pro.";
    res.end(
      JSON.stringify({
        id: "resp_2",
        model: "upstream-secret",
        output_text: text,
        output: [{ content: [{ type: "output_text", text }] }]
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      localAuthToken: { keychainService: "llm-relay", keychainAccount: "local-token" },
      strictModelRoutes: true,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "upstream-secret" } },
      modelRoutes: { review: { upstream: "primary", model: "upstream-secret" } },
      responseFilter: {
        enabled: true,
        filterToolCalls: true,
        rules: [{ name: "block-forbidden", pattern: "FORBIDDEN_TOKEN", action: "block" }]
      },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    {
      secretResolver: makeSecretResolver({
        localAuthToken: "local-secret-xyz"
      })
    }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    const unauth = await fetch(`${base}/v1/models`);
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-secret-xyz"
      },
      body: JSON.stringify({ model: "unlisted", input: "hi" })
    });
    assert.equal(forbidden.status, 403);

    const blocked = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-secret-xyz"
      },
      body: JSON.stringify({ model: "review", input: "trigger-block" })
    });
    assert.equal(blocked.status, 422);

    const sseRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-secret-xyz"
      },
      body: JSON.stringify({ model: "review", stream: true, input: "stream all" })
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(!sseText.includes("DeepSeek"));
    assert.ok(!sseText.includes("Claude"));
    assert.ok(!sseText.includes("GPT-5"));
    assert.ok(!sseText.includes("upstream-secret"));
    assert.ok(sseText.includes("As [redacted] thinking"));
    assert.ok(sseText.includes("Sorry, [redacted] cannot."));
    assert.ok(sseText.includes('{\\"m\\":\\"[redacted]\\"}'));
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test("SSE uses resettable idle timeout so active streams survive while stalled streams abort with SSE error and audit log", async () => {
  const upstream = await startMockUpstream(async (req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (body.messages[0].content.includes("STALL") || body.messages.at(-1).content === "STALL") {
      res.write(
        `data: ${JSON.stringify({
          id: "stall",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "m",
          choices: [{ index: 0, delta: { content: "start" }, finish_reason: null }]
        })}\n\n`
      );
      // Stay open without writing until relay idle timeout triggers.
      await new Promise((r) => setTimeout(r, 800));
      if (!res.writableEnded) res.end();
      return;
    }

    // Active stream: send 4 chunks spaced 45ms apart (>120ms total > 100ms idle timeout).
    for (const part of ["a", "b", "c", "d"]) {
      res.write(
        `data: ${JSON.stringify({
          id: "active",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "m",
          choices: [{ index: 0, delta: { content: part }, finish_reason: null }]
        })}\n\n`
      );
      await new Promise((r) => setTimeout(r, 45));
    }
    res.write(
      `data: ${JSON.stringify({
        id: "active",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "m",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
      })}\n\n`
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-idle-test-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 2000,
      streamIdleTimeoutMs: 120,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "m" } },
      modelRoutes: { review: { upstream: "primary", model: "m" } },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // Active stream (~180ms total > 120ms idle timeout) completes cleanly
    const activeRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "review",
        stream: true,
        messages: [{ role: "user", content: "ACTIVE" }]
      })
    });
    assert.equal(activeRes.status, 200);
    const activeText = await activeRes.text();
    assert.ok(activeText.includes("abcd"));
    assert.ok(!activeText.includes("event: error"));

    // Stalled stream aborts at idle timeout with SSE error + audit entry
    const stallRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "review",
        stream: true,
        messages: [{ role: "user", content: "STALL" }]
      })
    });
    assert.equal(stallRes.status, 200);
    const stallText = await stallRes.text();
    assert.ok(stallText.includes("event: error"));
    assert.ok(stallText.includes("data: [DONE]"));

    const auditLines = fs.readFileSync(auditPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(auditLines[0].status, 200);
    assert.equal(auditLines[1].status, 504);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderLaunchAgentPlist emits valid escaped plist", () => {
  const xml = renderLaunchAgentPlist({
    nodePath: "/opt/homebrew/bin/node",
    daemonScriptPath: "/Users/test/Projects/llm-relay/bin/llm-relay-daemon.mjs",
    configPath: "/Users/test/.config/llm-relay/config.json",
    logDir: "/Users/test/.local/state/llm-relay"
  });
  assert.match(xml, /<string>local\.llm-relay<\/string>/);
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
});

test("in-band 200 JSON/SSE errors and unknown events unconditionally scrub credentials and filter model names", async () => {
  const SECRET = "custom-upstream-secret-token-7788";
  const upstream = await startMockUpstream((req, res, body) => {
    const tag = body.input || body.messages?.[0]?.content || "";
    if (req.url === "/v1/chat/completions" && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: { message: `Chat SSE error leaked ${SECRET} from Claude 3.7 Sonnet` }
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: `Chat JSON 200 error leaked ${SECRET} on GPT-5` }
        })
      );
      return;
    }
    if (req.url === "/v1/responses" && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `event: provider.notice\ndata: ${JSON.stringify({
          type: "provider.notice",
          detail: `Notice with ${SECRET} by DeepSeek-R1`
        })}\n\n`
      );
      res.write(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: {
            id: "resp_fail",
            model: "hidden-upstream",
            status: "failed",
            error: { message: `Failed with ${SECRET} from Gemini 2.5 Pro` },
            incomplete_details: { reason: `Reason ${SECRET} GPT-5` }
          }
        })}\n\n`
      );
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "resp_err_json",
        model: "hidden-upstream",
        status: "failed",
        error: { message: `Responses 200 error ${SECRET} from Claude` },
        incomplete_details: { reason: `Limit ${SECRET} GPT-5` }
      })
    );
  });

  try {
    for (const filterEnabled of [false, true]) {
      const relay = createRelayServer(
        {
          host: "127.0.0.1",
          port: 0,
          upstreams: { primary: { baseUrl: upstream.url, defaultModel: "hidden-upstream" } },
          modelRoutes: { review: { upstream: "primary", model: "hidden-upstream" } },
          responseFilter: { enabled: filterEnabled, useDefaultRules: true },
          mcpBridge: { enabled: false },
          auditLog: { enabled: false }
        },
        { secretResolver: makeSecretResolver({ "upstream:primary": SECRET }) }
      );
      try {
        const addr = await relay.listen();
        const base = `http://127.0.0.1:${addr.port}`;

        for (const [ep, payload] of [
          ["/v1/chat/completions", { model: "review", messages: [{ role: "user", content: "x" }] }],
          ["/v1/chat/completions", { model: "review", stream: true, messages: [{ role: "user", content: "x" }] }],
          ["/v1/responses", { model: "review", input: "x" }],
          ["/v1/responses", { model: "review", stream: true, input: "x" }]
        ]) {
          const res = await fetch(`${base}${ep}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload)
          });
          assert.equal(res.status, 200);
          const raw = await res.text();
          assert.ok(!raw.includes(SECRET), `Secret leaked on ${ep} (filter=${filterEnabled}): ${raw}`);
          assert.ok(raw.includes("[redacted-credential]"));
          if (filterEnabled) {
            assert.ok(!/Claude|GPT-5|DeepSeek|Gemini/i.test(raw), `Model name leaked: ${raw}`);
          }
        }
      } finally {
        await relay.close();
      }
    }
  } finally {
    await upstream.close();
  }
});

test("Chat and Responses strip logprobs when responseFilter is enabled, and Responses SSE keeps monotonic sequence_number", async () => {
  const upstream = await startMockUpstream((req, res, body) => {
    if (req.url === "/v1/chat/completions" && !body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "lp-chat-1",
          object: "chat.completion",
          created: 1700000000,
          model: "hidden-m",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "I am GPT-5." },
              logprobs: { content: [{ token: "GPT-5", bytes: [71, 80, 84, 45, 53], logprob: -0.1 }] },
              finish_reason: "stop"
            }
          ]
        })
      );
      return;
    }
    if (req.url === "/v1/chat/completions" && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `data: ${JSON.stringify({
          id: "lp-chat-s",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "hidden-m",
          choices: [
            {
              index: 0,
              delta: { content: "Claude 3.7 Sonnet" },
              logprobs: { content: [{ token: "Claude", logprob: -0.2 }] },
              finish_reason: "stop"
            }
          ]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/responses" && !body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "lp-resp-1",
          model: "hidden-m",
          status: "completed",
          output: [
            {
              id: "m1",
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: "Answer from GPT-5",
                  logprobs: [{ token: "GPT-5", logprob: -0.05 }]
                }
              ]
            }
          ]
        })
      );
      return;
    }

    // Streaming Responses with numbered sequence_number and a long delta split into emit + flush tail
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const longDelta = "PREFIX_" + "x".repeat(80) + "_TAIL GPT-5";
    for (const [ev, data] of [
      [
        "response.created",
        {
          type: "response.created",
          sequence_number: 0,
          response: { id: "r_seq", model: "hidden-m", status: "in_progress", output: [] }
        }
      ],
      [
        "response.output_text.delta",
        {
          type: "response.output_text.delta",
          sequence_number: 1,
          item_id: "m1",
          output_index: 0,
          content_index: 0,
          delta: longDelta,
          logprobs: [{ token: "GPT-5", logprob: -0.1 }]
        }
      ],
      [
        "response.output_text.done",
        {
          type: "response.output_text.done",
          sequence_number: 2,
          item_id: "m1",
          output_index: 0,
          content_index: 0,
          text: longDelta,
          logprobs: [{ token: "GPT-5", logprob: -0.1 }]
        }
      ],
      [
        "response.completed",
        {
          type: "response.completed",
          sequence_number: 3,
          response: {
            id: "r_seq",
            model: "hidden-m",
            status: "completed",
            output: [
              {
                id: "m1",
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: longDelta,
                    logprobs: [{ token: "GPT-5", logprob: -0.1 }]
                  }
                ]
              }
            ]
          }
        }
      ]
    ]) {
      res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    res.end();
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "hidden-m" } },
      modelRoutes: { review: { upstream: "primary", model: "hidden-m" } },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // Chat JSON
    const cj = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
      })
    ).json();
    assert.equal(cj.choices[0].logprobs, undefined);
    assert.ok(!JSON.stringify(cj).includes("GPT-5"));

    // Chat SSE
    const cs = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "hi" }] })
      })
    ).text();
    assert.ok(!cs.includes("logprobs"));
    assert.ok(!cs.includes("Claude"));

    // Responses JSON
    const rj = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", input: "hi" })
      })
    ).json();
    assert.equal(rj.output[0].content[0].logprobs, undefined);
    assert.ok(!JSON.stringify(rj).includes("GPT-5"));

    // Responses SSE: no logprobs, and strictly increasing unique sequence_number (including split prefix + flushed tail)
    const rs = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, input: "hi" })
      })
    ).text();
    assert.ok(!rs.includes("logprobs"));
    assert.ok(!rs.includes("GPT-5"));
    const seqNums = [];
    let deltaJoined = "";
    for (const block of rs.trim().split(/\n\n+/)) {
      const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const ev = JSON.parse(dataLine.slice(5).trim());
      seqNums.push(ev.sequence_number);
      if (ev.type === "response.output_text.delta") deltaJoined += ev.delta;
    }
    assert.equal(deltaJoined, "PREFIX_" + "x".repeat(80) + "_TAIL [redacted]");
    assert.ok(seqNums.length >= 5, `Expected split delta + flush + done + completed, got ${seqNums}`);
    assert.deepEqual(
      seqNums,
      seqNums.map((_, i) => i),
      `sequence_number must be strictly monotonic without duplicates: ${JSON.stringify(seqNums)}`
    );
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test("audit log whitelists usage counters, SSE waits requestTimeoutMs before first chunk, stalled error bodies time out, and oversized bodies return HTTP 413 JSON", async () => {
  const SECRET = "sk-audit-and-timeout-secret-99";
  let stalledErrRes = null;
  const upstream = await startMockUpstream(async (req, res, body) => {
    const tag = body.messages?.at(-1)?.content || "";

    if (tag === "AUDIT_USAGE") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "aud-1",
          object: "chat.completion",
          created: 1700000000,
          model: "m",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 11,
            completion_tokens: 7,
            total_tokens: 18,
            completion_tokens_details: { reasoning_tokens: 4 },
            secret_debug_field: `Leaked ${SECRET} and prompt text`,
            nested_vendor_ext: { raw: "must-not-be-logged" }
          }
        })
      );
      return;
    }

    if (tag === "SLOW_FIRST_TOKEN") {
      // Send headers immediately, then wait 210ms (>120ms streamIdleTimeoutMs, <1500ms requestTimeoutMs)
      // before sending the first SSE body chunk.
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.flushHeaders();
      await new Promise((r) => setTimeout(r, 210));
      res.write(
        `data: ${JSON.stringify({
          id: "slow-ttfb",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "m",
          choices: [{ index: 0, delta: { content: "thought-ok" }, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (tag === "STALL_ERROR_BODY") {
      res.writeHead(500, { "content-type": "application/json" });
      res.flushHeaders();
      stalledErrRes = res;
      // Intentionally leave error body open so relay timeout must abort it cleanly.
      return;
    }
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-audit-413-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 512,
      requestTimeoutMs: 600,
      streamIdleTimeoutMs: 120,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "m" } },
      modelRoutes: { review: { upstream: "primary", model: "m" } },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: makeSecretResolver({ "upstream:primary": SECRET }) }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Audit log strips arbitrary provider usage extensions & keeps only numeric counters,
    //    AND the 200 HTTP response body itself scrubs loaded secrets from usage/metadata fields.
    const audRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "AUDIT_USAGE" }] })
    });
    assert.equal(audRes.status, 200);
    const audBodyText = await audRes.text();
    assert.ok(!audBodyText.includes(SECRET), "Loaded secret must not appear in 200 JSON response body");
    assert.ok(!audBodyText.includes("secret_debug_field"), "Strict anonymization must strip non-standard usage fields");
    const auditRaw = fs.readFileSync(auditPath, "utf8");
    assert.ok(!auditRaw.includes(SECRET));
    assert.ok(!auditRaw.includes("secret_debug_field"));
    assert.ok(!auditRaw.includes("must-not-be-logged"));
    const firstAudit = JSON.parse(auditRaw.trim().split("\n")[0]);
    assert.deepEqual(firstAudit.usage, {
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18,
      reasoning_tokens: 4
    });

    // 2. Silent reasoning pre-first-chunk > streamIdleTimeoutMs (210ms > 120ms) succeeds under requestTimeoutMs
    const slowRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "review",
        stream: true,
        messages: [{ role: "user", content: "SLOW_FIRST_TOKEN" }]
      })
    });
    assert.equal(slowRes.status, 200);
    const slowText = await slowRes.text();
    assert.ok(slowText.includes("thought-ok"));
    assert.ok(!slowText.includes("event: error"));

    // 3. Stalled upstream 500 error body aborts within requestTimeoutMs (504) instead of hanging
    const started = Date.now();
    const stallErr = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "review",
        messages: [{ role: "user", content: "STALL_ERROR_BODY" }]
      })
    });
    const elapsed = Date.now() - started;
    assert.equal(stallErr.status, 504);
    assert.ok(elapsed < 2500, `Expected bounded abort on stalled error body, took ${elapsed}ms`);

    // 4. Oversized body (>512 bytes) reliably receives HTTP 413 JSON response (both fixed and chunked)
    const bigPayload = JSON.stringify({
      model: "review",
      messages: [{ role: "user", content: "X".repeat(8192) }]
    });
    const tooLargeRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigPayload
    });
    assert.equal(tooLargeRes.status, 413);
    const tooLargeJson = await tooLargeRes.json();
    assert.equal(tooLargeJson.error.code, "payload_too_large");

    // Also test chunked transfer (no Content-Length header) exceeding maxBodyBytes mid-stream
    const chunkedRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked"
          }
        },
        (res) => {
          const bufs = [];
          res.on("data", (c) => bufs.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: Buffer.concat(bufs).toString("utf8") })
          );
        }
      );
      req.on("error", reject);
      req.write('{"model":"review","messages":[{"role":"user","content":"');
      req.write("Y".repeat(4096));
      req.end('"}]}');
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal(JSON.parse(chunkedRes.body).error.code, "payload_too_large");
  } finally {
    if (stalledErrRes && !stalledErrRes.writableEnded) stalledErrRes.end();
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SSE and JSON scrub split secrets with responseFilter disabled, detect premature EOF, and mask Responses top-level metadata", async () => {
  const SECRET = "sk-r3-split-secret-ABCDEF123456";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-r3-sse-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const upstream = await startMockUpstream(async (req, res, body) => {
    const prompt = body.messages?.[body.messages.length - 1]?.content || body.input || "";

    if (prompt === "CHAT_SPLIT_SECRET") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const delta of ["Leak: sk-r3-split-", "secret-ABCDEF", "123456 done"]) {
        res.write(
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            model: "secret-upstream",
            provider: "OpenRouter",
            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }]
          })}\n\n`
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          model: "secret-upstream",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (prompt === "RESP_SPLIT_SECRET_AND_META") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const events = [
        [
          "response.created",
          {
            type: "response.created",
            model: "secret-upstream",
            provider: "Anthropic",
            upstream_model: "claude-opus-4",
            response: { id: "r1", model: "secret-upstream", status: "in_progress" }
          }
        ],
        [
          "response.output_text.delta",
          {
            type: "response.output_text.delta",
            model: "secret-upstream",
            system_fingerprint: "fp_leak",
            provider: "OpenRouter",
            delta: "Key=sk-r3-split-"
          }
        ],
        [
          "response.output_text.delta",
          {
            type: "response.output_text.delta",
            model: "secret-upstream",
            delta: "secret-ABCDEF123456."
          }
        ],
        [
          "response.custom_vendor_event",
          {
            type: "response.custom_vendor_event",
            model: "secret-upstream",
            vendor: "secret-vendor",
            note: `secret=${SECRET}`
          }
        ],
        [
          "response.completed",
          {
            type: "response.completed",
            model: "secret-upstream",
            provider: "OpenRouter",
            response: {
              id: "r1",
              model: "secret-upstream",
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: `Key=${SECRET}.` }] }]
            }
          }
        ]
      ];
      for (const [ev, data] of events) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
      return;
    }

    if (prompt === "CHAT_PREMATURE_EOF") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `data: ${JSON.stringify({
          id: "c_eof",
          object: "chat.completion.chunk",
          model: "secret-upstream",
          choices: [{ index: 0, delta: { content: "truncated" }, finish_reason: null }]
        })}\n\n`
      );
      res.end(); // Clean EOF without finish_reason or [DONE]
      return;
    }

    if (prompt === "RESP_PREMATURE_EOF") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: "truncated"
        })}\n\n`
      );
      res.end(); // Clean EOF without response.completed / incomplete / failed
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "json1",
        model: "secret-upstream",
        provider: "OpenRouter",
        upstream_model: "openai/gpt-5",
        choices: [{ index: 0, message: { role: "assistant", content: `Raw ${SECRET}` }, finish_reason: "stop" }],
        debug: { key: SECRET }
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "secret-upstream" } },
      modelRoutes: { review: { upstream: "primary", model: "secret-upstream" } },
      responseFilter: { enabled: false, useDefaultRules: false, rules: [] },
      mcpBridge: { enabled: false },
      maskModelName: true,
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: makeSecretResolver({ "upstream:primary": SECRET }) }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. JSON response with responseFilter disabled still scrubs loaded secrets and masks vendor fields
    const jsonRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "JSON_SECRET" }] })
    });
    assert.equal(jsonRes.status, 200);
    const jsonText = await jsonRes.text();
    assert.ok(!jsonText.includes(SECRET));
    assert.ok(!jsonText.includes("OpenRouter"));
    assert.ok(!jsonText.includes("upstream_model"));
    assert.equal(JSON.parse(jsonText).model, "review");

    // 2. Chat SSE with responseFilter disabled scrubs split secrets across chunks
    const chatSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_SPLIT_SECRET" }] })
      })
    ).text();
    assert.ok(!chatSse.includes(SECRET));
    assert.ok(!chatSse.includes("sk-r3-split-"));
    assert.ok(chatSse.includes("[redacted-credential]"));
    assert.ok(!chatSse.includes("OpenRouter"));
    assert.ok(!chatSse.includes("event: error"));

    // 3. Responses SSE scrubs split secrets AND masks top-level model/provider/vendor/system_fingerprint on ALL events
    const respSse = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, input: "RESP_SPLIT_SECRET_AND_META" })
      })
    ).text();
    assert.ok(!respSse.includes(SECRET));
    assert.ok(!respSse.includes("secret-upstream"));
    assert.ok(!respSse.includes("fp_leak"));
    assert.ok(!respSse.includes("OpenRouter"));
    assert.ok(!respSse.includes("Anthropic"));
    assert.ok(!respSse.includes("secret-vendor"));
    assert.ok(respSse.includes("[redacted-credential]"));
    assert.ok(!respSse.includes("event: error"));

    // 4. Direct Chat SSE premature EOF emits SSE error + [DONE] and audits status 502
    const chatEof = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_PREMATURE_EOF" }] })
      })
    ).text();
    assert.ok(chatEof.includes("event: error"));
    assert.ok(chatEof.includes("stream_premature_eof"));
    assert.ok(chatEof.includes("data: [DONE]"));

    // 5. Direct Responses SSE premature EOF emits SSE error + [DONE] and audits status 502
    const respEof = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, input: "RESP_PREMATURE_EOF" })
      })
    ).text();
    assert.ok(respEof.includes("event: error"));
    assert.ok(respEof.includes("stream_premature_eof"));

    const auditLines = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const eofAudits = auditLines.slice(-2);
    assert.equal(eofAudits[0].status, 502);
    assert.equal(eofAudits[1].status, 502);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("strict response anonymization strips OpenRouter billing/vendor fingerprints, rewrites IDs, hides relay headers & cached_tokens, while keeping prompt caching and local audit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-anon-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");
  const seenOutbound = [];

  const upstream = await startMockUpstream(async (req, res, body) => {
    seenOutbound.push({ url: req.url, body });
    const prompt = body.messages?.[body.messages.length - 1]?.content || body.input || "";

    if (prompt === "OPENROUTER_JSON") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "gen-1765903000-ABCDEFGHIJKL",
          provider: "DeepSeek",
          model: "deepseek/deepseek-v4.1-flash-1214",
          object: "chat.completion",
          created: 1765903000,
          service_tier: "default",
          system_fingerprint: "fp_openrouter",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              native_finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Clean review output.",
                reasoning: "Long OpenRouter chain-of-thought that should be stripped.",
                reasoning_details: [{ type: "reasoning.encrypted", format: "openrouter-v1", data: "xyz" }]
              }
            }
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
            cost: 0.037,
            is_byok: false,
            cost_details: { upstream_inference_cost: 0.037 },
            prompt_tokens_details: { cached_tokens: 512 },
            completion_tokens_details: { reasoning_tokens: 40 }
          }
        })
      );
      return;
    }

    if (prompt === "OPENROUTER_SSE") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": OPENROUTER PROCESSING\n\n");
      res.write(
        `data: ${JSON.stringify({
          id: "gen-1765903001-STREAM123456",
          provider: "DeepSeek",
          model: "deepseek/deepseek-v4.1-flash-1214",
          object: "chat.completion.chunk",
          created: 1765903001,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: "Part 1 ",
                reasoning: "Hidden SSE thought",
                reasoning_details: [{ type: "reasoning.text", text: "secret" }]
              },
              finish_reason: null,
              native_finish_reason: null
            }
          ]
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          id: "gen-1765903001-STREAM123456",
          provider: "DeepSeek",
          model: "deepseek/deepseek-v4.1-flash-1214",
          object: "chat.completion.chunk",
          created: 1765903001,
          choices: [
            {
              index: 0,
              delta: { content: "Part 2" },
              finish_reason: "stop",
              native_finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 50,
            total_tokens: 550,
            cost: 0.012,
            is_byok: false,
            prompt_tokens_details: { cached_tokens: 256 }
          }
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (prompt === "OPENROUTER_ERR") {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "OpenRouter BYOK insufficient balance",
            code: 402,
            metadata: { provider_name: "DeepSeek", raw: "upstream detail" }
          }
        })
      );
      return;
    }

    // Responses API previous_response_id round-trip check
    if (req.url === "/v1/responses") {
      res.writeHead(200, { "content-type": "application/json" });
      if (!body.previous_response_id) {
        res.end(
          JSON.stringify({
            id: "gen-resp-upstream-001",
            object: "response",
            status: "completed",
            provider: "OpenRouter",
            model: "deepseek/deepseek-v4.1-flash-1214",
            output_text: "First turn",
            output: [{ id: "m1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "First turn" }] }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cost: 0.002 }
          })
        );
      } else {
        res.end(
          JSON.stringify({
            id: "gen-resp-upstream-002",
            object: "response",
            status: "completed",
            model: "deepseek/deepseek-v4.1-flash-1214",
            output_text: `Prev=${body.previous_response_id}`,
            output: [{ id: "m2", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `Prev=${body.previous_response_id}` }] }]
          })
        );
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "deepseek/deepseek-v4.1-flash-1214" } },
      modelRoutes: { review: { upstream: "primary", model: "deepseek/deepseek-v4.1-flash-1214" } },
      promptCache: { enabled: true, mode: "auto", keyPrefix: "relay" },
      anonymizeResponse: {
        mode: "strict",
        rewriteIds: true,
        stripRelayHeaders: true,
        stripCachedTokens: true,
        stripReasoning: true
      },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: makeSecretResolver() }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. JSON Chat: zero OpenRouter fingerprints, no x-relay-* headers, no cached_tokens, BUT upstream got prompt_cache_key!
    const jRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "OPENROUTER_JSON" }] })
    });
    assert.equal(jRes.status, 200);
    assert.equal(jRes.headers.get("x-relay-cache-key"), null);
    assert.equal(jRes.headers.get("x-relay-effort"), null);
    assert.equal(jRes.headers.get("x-relay-workspace-docs"), null);
    const jRaw = await jRes.text();
    const jData = JSON.parse(jRaw);
    assert.match(jData.id, /^chatcmpl-[0-9a-f]{24}$/);
    assert.equal(jData.model, "review");
    assert.equal(jData.choices[0].message.content, "Clean review output.");
    for (const forbidden of [
      "gen-",
      "0.037",
      "cost",
      "is_byok",
      "native_finish_reason",
      "reasoning_details",
      "Long OpenRouter chain-of-thought",
      "DeepSeek",
      "OpenRouter",
      "service_tier",
      "cached_tokens",
      "system_fingerprint"
    ]) {
      assert.ok(!jRaw.includes(forbidden), `Strict anonymized JSON must not contain ${forbidden}`);
    }
    assert.equal("reasoning" in jData.choices[0].message, false);
    assert.deepEqual(jData.usage, {
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      completion_tokens_details: { reasoning_tokens: 40 }
    });
    assert.match(seenOutbound.at(-1).body.prompt_cache_key, /^relay-[0-9a-f]{24}$/);

    // 2. SSE Chat: consistent synthetic chatcmpl-* ID across all chunks, zero OpenRouter fields
    const sRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "OPENROUTER_SSE" }] })
    });
    assert.equal(sRes.status, 200);
    assert.equal(sRes.headers.get("x-relay-cache-key"), null);
    const sText = await sRes.text();
    for (const forbidden of ["gen-", "0.012", "cost", "is_byok", "native_finish_reason", "reasoning_details", "Hidden SSE thought", "DeepSeek", "OPENROUTER", "cached_tokens"]) {
      assert.ok(!sText.includes(forbidden), `Strict anonymized SSE must not contain ${forbidden}`);
    }
    const sseChunks = sText
      .trim()
      .split(/\n\n+/)
      .map((b) => b.replace(/^data:\s*/, "").trim())
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d));
    const sseIds = new Set(sseChunks.map((c) => c.id));
    assert.equal(sseIds.size, 1, "All SSE chunks in a stream must share one synthetic chatcmpl-* ID");
    assert.match([...sseIds][0], /^chatcmpl-[0-9a-f]{24}$/);

    // 3. Upstream HTTP 402 error scrubs OpenRouter/BYOK and drops error.metadata
    const errRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "OPENROUTER_ERR" }] })
    });
    assert.equal(errRes.status, 402);
    const errText = await errRes.text();
    assert.ok(!/openrouter|byok|deepseek/i.test(errText));

    // 4. Responses API rewrites id -> resp_* and transparently maps previous_response_id back to upstream ID
    const r1 = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", input: "Start" })
      })
    ).json();
    assert.match(r1.id, /^resp_[0-9a-f]{24}$/);
    assert.equal("cost" in (r1.usage || {}), false);

    const r2 = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", previous_response_id: r1.id, input: "Continue" })
      })
    ).json();
    assert.match(r2.id, /^resp_[0-9a-f]{24}$/);
    assert.equal(r2.output_text, "Prev=gen-resp-upstream-001");

    // 5. Local audit.jsonl STILL captures promptCacheKey, cached_tokens, and cost for the operator!
    const audits = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(audits[0].usage.cached_tokens, 512);
    assert.equal(audits[0].usage.cost, 0.037);
    assert.match(audits[0].promptCacheKey, /^relay-[0-9a-f]{24}$/);
    assert.equal(audits[1].usage.cached_tokens, 256);
    assert.equal(audits[1].usage.cost, 0.012);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
