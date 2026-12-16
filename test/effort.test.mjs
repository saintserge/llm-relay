import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runAskCli } from "../src/client.mjs";
import {
  createTemplateConfig,
  normalizeConfig,
  resolveEffort,
  resolveModelRoute
} from "../src/config.mjs";
import { applyEffortToPayload } from "../src/prompt.mjs";
import { createRelayServer } from "../src/server.mjs";

const mockSecretResolver = {
  clear() {},
  getLoadedSecrets() {
    return ["sk-mock-effort-secret"];
  },
  resolve() {
    return "sk-mock-effort-secret";
  }
};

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
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test("resolveEffort defaults to max when supported, otherwise xhigh, or highest supported level", () => {
  const cfg = normalizeConfig({
    defaultEffort: "auto",
    upstreams: {
      primary: { baseUrl: "https://api.example.com/v1", defaultModel: "m0" }
    },
    modelRoutes: {
      defaultRoute: { upstream: "primary", model: "m-default" },
      maxCapable: {
        upstream: "primary",
        model: "m-max",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
      },
      highOnly: {
        upstream: "primary",
        model: "m-high",
        supportedEfforts: ["low", "medium", "high"]
      },
      noReasoning: {
        upstream: "primary",
        model: "m-fast",
        effortParam: "none"
      },
      openRouterStyle: {
        upstream: "primary",
        model: "m-or",
        effortParam: "reasoning_object",
        supportedEfforts: ["medium", "high", "xhigh"]
      }
    }
  });

  // Unspecified supportedEfforts -> defaults to xhigh
  assert.equal(
    resolveEffort({ config: cfg, route: resolveModelRoute(cfg, "defaultRoute") }).effort,
    "xhigh"
  );

  // max present in supportedEfforts -> defaults to max
  assert.equal(
    resolveEffort({ config: cfg, route: resolveModelRoute(cfg, "maxCapable") }).effort,
    "max"
  );

  // only up to high supported -> defaults to high
  assert.equal(
    resolveEffort({ config: cfg, route: resolveModelRoute(cfg, "highOnly") }).effort,
    "high"
  );

  // explicit unsupported effort rejects with 400 (no silent downgrade)
  assert.throws(
    () =>
      resolveEffort({
        config: cfg,
        route: resolveModelRoute(cfg, "highOnly"),
        requestedEffort: "max"
      }),
    (err) => err.statusCode === 400 && err.code === "unsupported_effort"
  );

  // effortParam="none" rejects explicit concrete effort and invalid values
  assert.throws(
    () =>
      resolveEffort({
        config: cfg,
        route: resolveModelRoute(cfg, "noReasoning"),
        requestedEffort: "high"
      }),
    (err) => err.statusCode === 400 && err.code === "unsupported_effort"
  );
  assert.throws(
    () =>
      resolveEffort({
        config: cfg,
        route: resolveModelRoute(cfg, "noReasoning"),
        requestedEffort: "invalid-lvl"
      }),
    (err) => err.statusCode === 400 && err.code === "invalid_effort"
  );
  assert.equal(
    resolveEffort({
      config: cfg,
      route: resolveModelRoute(cfg, "noReasoning"),
      requestedEffort: "off"
    }).effort,
    null
  );

  // invalid effort rejects with 400
  assert.throws(
    () =>
      resolveEffort({
        config: cfg,
        route: resolveModelRoute(cfg, "defaultRoute"),
        requestedEffort: "turbo"
      }),
    (err) => err.statusCode === 400 && err.code === "invalid_effort"
  );

  // effort="off" or effortParam="none" strips both reasoning_effort and reasoning.effort
  const stripped = applyEffortToPayload(
    { model: "m", reasoning_effort: "high", reasoning: { effort: "high" } },
    "chat",
    null,
    "none"
  );
  assert.equal("reasoning_effort" in stripped, false);
  assert.equal("reasoning" in stripped, false);

  // /v1/responses strips reasoning_effort while setting reasoning.effort
  const respCleaned = applyEffortToPayload(
    { model: "m", input: "hi", reasoning_effort: "high" },
    "responses",
    "high",
    "auto"
  );
  assert.equal("reasoning_effort" in respCleaned, false);
  assert.deepEqual(respCleaned.reasoning, { effort: "high" });

  // reasoning_object style
  const orEffort = resolveEffort({ config: cfg, route: resolveModelRoute(cfg, "openRouterStyle") });
  assert.equal(orEffort.effort, "xhigh");
  assert.equal(orEffort.effortParam, "reasoning_object");
  const orPayload = applyEffortToPayload(
    { model: "m-or", messages: [{ role: "user", content: "hi" }] },
    "chat",
    orEffort.effort,
    orEffort.effortParam
  );
  assert.deepEqual(orPayload.reasoning, { effort: "xhigh" });
  assert.equal("reasoning_effort" in orPayload, false);
});

test("template config inherits top-level defaultEffort and pairs gpt-5 with matching supportedEfforts", () => {
  const tpl = createTemplateConfig();
  const normDefault = normalizeConfig(tpl);
  assert.equal(
    resolveEffort({ config: normDefault, route: resolveModelRoute(normDefault, "review") }).effort,
    "high"
  );

  // Editing top-level defaultEffort propagates to review/coder routes (no hardcoded "auto" shadowing).
  const editedTop = normalizeConfig({ ...tpl, defaultEffort: "low" });
  assert.equal(
    resolveEffort({ config: editedTop, route: resolveModelRoute(editedTop, "review") }).effort,
    "low"
  );
  assert.equal(
    resolveEffort({ config: editedTop, route: resolveModelRoute(editedTop, "coder") }).effort,
    "low"
  );

  const editedUpstream = normalizeConfig({
    ...tpl,
    upstreams: {
      primary: { ...tpl.upstreams.primary, defaultEffort: "medium" }
    }
  });
  assert.equal(
    resolveEffort({ config: editedUpstream, route: resolveModelRoute(editedUpstream, "review") }).effort,
    "medium"
  );
});

test("relay applies default xhigh/max effort, reasoning_object overrides, disabled routes, and CLI --effort end-to-end", async () => {
  const seen = [];
  const upstream = await startMockUpstream((req, res, body) => {
    seen.push({ url: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.endsWith("/responses")) {
      res.end(
        JSON.stringify({
          id: "resp_eff",
          model: "secret-m",
          output_text: "ok",
          output: [{ content: [{ type: "output_text", text: "ok" }] }]
        })
      );
      return;
    }
    res.end(
      JSON.stringify({
        id: "chat_eff",
        object: "chat.completion",
        created: 1700000000,
        model: "secret-m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-eff-test-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      defaultEffort: "auto",
      upstreams: {
        primary: { baseUrl: upstream.url, defaultModel: "secret-m" }
      },
      modelRoutes: {
        review: { upstream: "primary", model: "secret-m" },
        deep: {
          upstream: "primary",
          model: "secret-m",
          supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
        },
        capped: {
          upstream: "primary",
          model: "secret-m",
          supportedEfforts: ["low", "medium", "high"]
        },
        disabled: {
          upstream: "primary",
          model: "secret-m",
          effortParam: "none"
        },
        nestedObj: {
          upstream: "primary",
          model: "secret-m",
          effortParam: "reasoning_object",
          supportedEfforts: ["low", "medium", "high"]
        }
      },
      workspaceContext: { enabled: false, allowedRoots: [tmpDir] },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. /v1/relay/tools shows resolved default efforts per alias
    const toolsMeta = await fetch(`${base}/v1/relay/tools`).then((r) => r.json());
    assert.equal(toolsMeta.modelRoutes.review.defaultEffort, "xhigh");
    assert.equal(toolsMeta.modelRoutes.deep.defaultEffort, "max");
    assert.equal(toolsMeta.modelRoutes.capped.defaultEffort, "high");
    assert.equal(toolsMeta.modelRoutes.disabled.defaultEffort, null);

    // 2. Default route sends reasoning_effort: "xhigh"
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-relay-effort"), "xhigh");
    assert.equal(seen.at(-1).body.reasoning_effort, "xhigh");

    // 3. Route advertising max defaults to reasoning.effort: "max" on /v1/responses and strips reasoning_effort
    const r2 = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deep", input: "analyze" })
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-relay-effort"), "max");
    assert.deepEqual(seen.at(-1).body.reasoning, { effort: "max" });
    assert.equal("reasoning_effort" in seen.at(-1).body, false);

    // 4. Chat route with reasoning_object respects valid body.reasoning.effort and rejects unsupported/conflicting values
    const rNestedOk = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "nestedObj",
        reasoning: { effort: "low" },
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(rNestedOk.status, 200);
    assert.equal(rNestedOk.headers.get("x-relay-effort"), "low");
    assert.deepEqual(seen.at(-1).body.reasoning, { effort: "low" });
    assert.equal("reasoning_effort" in seen.at(-1).body, false);

    const rNestedBad = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "nestedObj",
        reasoning: { effort: "max" },
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(rNestedBad.status, 400);

    const rConflict = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "nestedObj",
        reasoning_effort: "low",
        reasoning: { effort: "high" },
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(rConflict.status, 400);

    // 5. Disabled route rejects explicit body & header efforts and strips off/auto
    const rDisabledBody = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "disabled",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(rDisabledBody.status, 400);

    const rDisabledHdr = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-effort": "high" },
      body: JSON.stringify({ model: "disabled", input: "hi" })
    });
    assert.equal(rDisabledHdr.status, 400);

    const rDisabledOk = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "disabled",
        reasoning_effort: "off",
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(rDisabledOk.status, 200);
    assert.equal("reasoning_effort" in seen.at(-1).body, false);
    assert.equal("reasoning" in seen.at(-1).body, false);

    // 6. CLI --effort high forwards cleanly via x-relay-effort
    let cliOut = "";
    const code = await runAskCli(
      ["--url", base, "--model", "deep", "--effort", "high", "Review this"],
      {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (cliOut += s) },
        stderr: { write: () => {} }
      }
    );
    assert.equal(code, 0);
    assert.equal(cliOut.trim(), "ok");
    assert.equal(seen.at(-1).body.reasoning_effort, "high");

    // 7. Malformed bodies return 400
    const badMsgs = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [] })
    });
    assert.equal(badMsgs.status, 400);

    const badReasoning = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", input: "hi", reasoning: "invalid" })
    });
    assert.equal(badReasoning.status, 400);

    const auditEntries = fs.readFileSync(auditPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(auditEntries[0].effort, "xhigh");
    assert.equal(auditEntries[1].effort, "max");
    assert.equal(auditEntries[2].effort, "low");
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
