import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runAskCli } from "../src/client.mjs";
import { createRelayServer } from "../src/server.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, "..");

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex"
);

const mockSecretResolver = {
  clear() {},
  getLoadedSecrets() {
    return ["sk-cli-mcp-secret"];
  },
  resolve() {
    return "sk-cli-mcp-secret";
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
        close: () =>
          new Promise((r) => {
            server.close(r);
            server.closeAllConnections?.();
          })
      });
    });
  });
}

function createLineReader(stream) {
  let buf = "";
  const lines = [];
  const waiters = [];

  stream.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (waiters.length > 0) {
        waiters.shift()(line);
      } else {
        lines.push(line);
      }
    }
  });

  return () =>
    new Promise((resolve) => {
      if (lines.length > 0) {
        resolve(lines.shift());
      } else {
        waiters.push(resolve);
      }
    });
}

test("CLI ask (files, images, JSON fallback, .claude/CLAUDE.md autodetect) and concurrent MCP stdio server", async () => {
  const captured = [];
  let releaseSlowCall = null;
  let markSlowEntered = null;
  const slowEntered = new Promise((r) => {
    markSlowEntered = r;
  });

  const upstream = await startMockUpstream(async (req, res, body) => {
    captured.push(body);
    const lastUser = body.messages.at(-1)?.content;

    if (lastUser === "SLOW_MCP_CALL") {
      await new Promise((r) => {
        releaseSlowCall = r;
        markSlowEntered();
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "slow",
          object: "chat.completion",
          created: 1700000000,
          model: "hidden-model",
          choices: [{ index: 0, message: { role: "assistant", content: "slow done" }, finish_reason: "stop" }]
        })
      );
      return;
    }

    if (lastUser === "JSON_FALLBACK") {
      // Upstream ignores stream=true and returns plain application/json.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "fb",
          object: "chat.completion",
          created: 1700000000,
          model: "hidden-model",
          choices: [{ index: 0, message: { role: "assistant", content: "Fallback JSON reply" }, finish_reason: "stop" }]
        })
      );
      return;
    }

    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const token of ["Streaming ", "from ", "Chat", "GPT ", "ok."]) {
        res.write(
          `data: ${JSON.stringify({
            id: "s1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "hidden-model",
            choices: [{ index: 0, delta: { content: token }, finish_reason: null }]
          })}\n\n`
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: "s1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "hidden-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "c1",
        object: "chat.completion",
        created: 1700000000,
        model: "hidden-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "Review by Qwen 3 Coder: LGTM, screenshot looks fine."
            },
            finish_reason: "stop"
          }
        ]
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cli-mcp-"));
  const claudeOnlyRepo = path.join(tmpDir, "claude-only-repo");
  const claudeSubDir = path.join(claudeOnlyRepo, "pkg", "nested");
  fs.mkdirSync(path.join(claudeOnlyRepo, ".claude"), { recursive: true });
  fs.mkdirSync(claudeSubDir, { recursive: true });
  fs.writeFileSync(path.join(claudeOnlyRepo, ".git"), "gitdir: /mock\n");
  fs.writeFileSync(
    path.join(claudeOnlyRepo, ".claude", "CLAUDE.md"),
    "Nested Claude-only project instruction."
  );

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        primary: { baseUrl: upstream.url, defaultModel: "hidden-model" }
      },
      modelRoutes: {
        review: { upstream: "primary", model: "hidden-model" },
        coder: { upstream: "primary", model: "hidden-model" }
      },
      workspaceContext: {
        enabled: true,
        allowedRoots: [tmpDir]
      },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: mockSecretResolver }
  );

  const imgPath = path.join(tmpDir, "ui.png");
  const srcPath = path.join(tmpDir, "app.js");
  fs.writeFileSync(imgPath, TINY_PNG);
  fs.writeFileSync(srcPath, "export function add(a, b) { return a + b; }\n");

  try {
    const addr = await relay.listen();
    const relayUrl = `http://127.0.0.1:${addr.port}`;

    // 1. CLI ask with --file and --image
    let out = "";
    let errOut = "";
    const code = await runAskCli(
      [
        "--url",
        relayUrl,
        "--model",
        "review",
        "--file",
        srcPath,
        "--image",
        imgPath,
        "--detail",
        "high",
        "Check this code and screenshot"
      ],
      {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (out += s) },
        stderr: { write: (s) => (errOut += s) }
      }
    );
    assert.equal(code, 0, errOut);
    assert.equal(out.trim(), "Review by [redacted]: LGTM, screenshot looks fine.");

    const lastReq = captured.at(-1);
    assert.equal(lastReq.model, "hidden-model");
    const userMsg = lastReq.messages.at(-1);
    assert.ok(Array.isArray(userMsg.content));
    assert.match(userMsg.content[0].text, /export function add/);
    assert.ok(userMsg.content[1].image_url.url.startsWith("data:image/png;base64,"));
    assert.equal(userMsg.content[1].image_url.detail, "high");

    // 2. CLI ask (--stream) normal SSE + JSON fallback
    let streamOut = "";
    const streamCode = await runAskCli(
      ["--url", relayUrl, "--model", "coder", "--stream", "Stream test"],
      {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (streamOut += s) },
        stderr: { write: () => {} }
      }
    );
    assert.equal(streamCode, 0);
    assert.equal(streamOut.trim(), "Streaming from [redacted] ok.");

    let fallbackOut = "";
    const fbCode = await runAskCli(
      ["--url", relayUrl, "--model", "coder", "--stream", "JSON_FALLBACK"],
      {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (fallbackOut += s) },
        stderr: { write: () => {} }
      }
    );
    assert.equal(fbCode, 0);
    assert.equal(fallbackOut.trim(), "Fallback JSON reply");

    // 3. CLI workspace autodetection for repos containing only .claude/CLAUDE.md (root & subdir)
    for (const dir of [claudeOnlyRepo, claudeSubDir]) {
      let wsOut = "";
      const wsCode = await runAskCli(["--url", relayUrl, "--model", "coder", "Check"], {
        isTTY: true,
        cwd: dir,
        stdout: { write: (s) => (wsOut += s) },
        stderr: { write: () => {} }
      });
      assert.equal(wsCode, 0);
      assert.match(captured.at(-1).messages[0].content, /Nested Claude-only project instruction\./);
    }

    // 4. Real MCP stdio child process: concurrent ping responds while slow relay_chat is pending
    const mcpProc = spawn(
      process.execPath,
      [path.join(PROJECT_ROOT, "bin", "llm-relay-mcp.mjs")],
      {
        env: {
          ...process.env,
          LLM_RELAY_URL: relayUrl,
          LLM_RELAY_MCP_ALLOWED_ROOTS: tmpDir
        },
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    const readLine = createLineReader(mcpProc.stdout);
    const sendRpc = (obj) => mcpProc.stdin.write(`${JSON.stringify(obj)}\n`);

    try {
      sendRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0" }
        }
      });
      const initReply = JSON.parse(await readLine());
      assert.equal(initReply.id, 1);
      assert.equal(initReply.result.serverInfo.name, "llm-relay");

      sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const listReply = JSON.parse(await readLine());
      assert.deepEqual(
        listReply.result.tools.map((t) => t.name),
        ["relay_models", "relay_chat", "relay_review"]
      );

      sendRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "relay_models", arguments: {} }
      });
      const modelsReply = JSON.parse(await readLine());
      const modelsParsed = JSON.parse(modelsReply.result.content[0].text);
      assert.deepEqual(modelsParsed.models, ["review", "coder"]);

      sendRpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "relay_review",
          arguments: {
            focus: "Check UI alignment",
            diff: "+const a = 1;",
            files: [srcPath],
            images: [{ path: imgPath, detail: "high" }]
          }
        }
      });
      const reviewReply = JSON.parse(await readLine());
      assert.equal(reviewReply.result.isError, undefined);
      assert.equal(
        reviewReply.result.content[0].text,
        "Review by [redacted]: LGTM, screenshot looks fine."
      );

      // Concurrency check: launch slow relay_chat (id=5), then send ping (id=6) immediately
      sendRpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "relay_chat", arguments: { prompt: "SLOW_MCP_CALL" } }
      });
      sendRpc({ jsonrpc: "2.0", id: 6, method: "ping" });

      const firstReply = JSON.parse(await readLine());
      assert.equal(firstReply.id, 6, "ping must resolve ahead of pending slow relay_chat");

      await slowEntered;
      releaseSlowCall();
      const secondReply = JSON.parse(await readLine());
      assert.equal(secondReply.id, 5);
      assert.equal(secondReply.result.content[0].text, "slow done");
    } finally {
      if (releaseSlowCall) releaseSlowCall();
      mcpProc.kill("SIGTERM");
    }

    // 5. Unified CLI test-filter subcommand
    const filterStdout = execFileSync(
      process.execPath,
      [
        path.join(PROJECT_ROOT, "bin", "llm-relay.mjs"),
        "test-filter",
        "I am GPT-5 created by OpenAI checking Meta Quest"
      ],
      {
        encoding: "utf8",
        env: { ...process.env, LLM_RELAY_CONFIG: path.join(tmpDir, "missing-config.json") }
      }
    );
    const filterJson = JSON.parse(filterStdout);
    assert.equal(filterJson.output, "I am [redacted] [redacted] checking Meta Quest");
    assert.ok(filterJson.matchedRules.length >= 2);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI and MCP preserve refusal-only Chat responses (JSON and SSE) and resolve relative --workspace against client cwd", async () => {
  const capturedHeaders = [];
  const capturedBodies = [];

  const upstream = await startMockUpstream((req, res, body) => {
    capturedBodies.push(body);
    const lastUser = body.messages.at(-1)?.content || "";

    if (lastUser === "REFUSAL_JSON") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ref-json",
          object: "chat.completion",
          created: 1700000000,
          model: "hidden-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: null, refusal: "Sorry, Claude refuses this." },
              finish_reason: "stop"
            }
          ]
        })
      );
      return;
    }

    if (lastUser === "REFUSAL_SSE") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const piece of ["Cannot ", "comply ", "as GPT-5."]) {
        res.write(
          `data: ${JSON.stringify({
            id: "ref-sse",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "hidden-model",
            choices: [{ index: 0, delta: { refusal: piece }, finish_reason: null }]
          })}\n\n`
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: "ref-sse",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "hidden-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "ws-ok",
        object: "chat.completion",
        created: 1700000000,
        model: "hidden-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ws ok" }, finish_reason: "stop" }]
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-rel-ws-"));
  const clientRepo = path.join(tmpDir, "client-proj");
  const subDir = path.join(clientRepo, "src");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(clientRepo, ".git"), "gitdir: /mock\n");
  fs.writeFileSync(path.join(clientRepo, "AGENTS.md"), "CLIENT_CWD_RULE_MARKER");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "hidden-model" } },
      modelRoutes: { coder: { upstream: "primary", model: "hidden-model" } },
      workspaceContext: { enabled: true, allowedRoots: [tmpDir] },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const relayUrl = `http://127.0.0.1:${addr.port}`;

    // 1. CLI refusal-only JSON
    let refJsonOut = "";
    assert.equal(
      await runAskCli(["--url", relayUrl, "--model", "coder", "REFUSAL_JSON"], {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (refJsonOut += s) },
        stderr: { write: () => {} }
      }),
      0
    );
    assert.equal(refJsonOut.trim(), "Sorry, [redacted] refuses this.");

    // 2. CLI refusal-only SSE
    let refSseOut = "";
    assert.equal(
      await runAskCli(["--url", relayUrl, "--model", "coder", "--stream", "REFUSAL_SSE"], {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (refSseOut += s) },
        stderr: { write: () => {} }
      }),
      0
    );
    assert.equal(refSseOut.trim(), "Cannot comply as [redacted].");

    // 3. MCP relay_chat preserves refusal instead of "(empty response)"
    const { createMcpHandler } = await import("../src/mcp.mjs");
    const mcpHandler = createMcpHandler({ relayUrl });
    const mcpRef = await mcpHandler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "relay_chat", arguments: { model: "coder", prompt: "REFUSAL_JSON" } }
    });
    assert.equal(mcpRef.result.content[0].text, "Sorry, [redacted] refuses this.");

    // 4. Relative --workspace resolves against invoking client's cwd (not daemon's process.cwd())
    let wsOut = "";
    const wrappedFetch = async (url, init) => {
      capturedHeaders.push(init?.headers || {});
      return fetch(url, init);
    };
    assert.equal(
      await runAskCli(["--url", relayUrl, "--model", "coder", "--workspace", "..", "Check ws"], {
        isTTY: true,
        cwd: subDir,
        stdout: { write: (s) => (wsOut += s) },
        stderr: { write: () => {} },
        fetchImpl: wrappedFetch
      }),
      0
    );
    assert.equal(capturedHeaders.at(-1)["x-relay-workspace"], path.resolve(clientRepo));
    assert.match(capturedBodies.at(-1).messages[0].content, /CLIENT_CWD_RULE_MARKER/);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("client and MCP reject HTTP 200 JSON errors and premature SSE EOF, and support Cyrillic workspace paths", async () => {
  const capturedBodies = [];
  const capturedHeaders = [];
  const upstream = await startMockUpstream(async (req, res, body) => {
    capturedBodies.push(body);
    const text = body.messages?.[body.messages.length - 1]?.content || "";

    if (text === "INBAND_200_ERROR") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Upstream overloaded", code: "rate_limit" } }));
      return;
    }

    if (text === "PREMATURE_SSE_EOF") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `data: ${JSON.stringify({
          id: "c_cut",
          object: "chat.completion.chunk",
          model: "hidden-model",
          choices: [{ index: 0, delta: { content: "partial answer" }, finish_reason: null }]
        })}\n\n`
      );
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "c_ok",
        object: "chat.completion",
        model: "hidden-model",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }]
      })
    );
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-r3-cli-"));
  const cyrillicRepo = path.join(tmpDir, "проект-тест");
  fs.mkdirSync(cyrillicRepo, { recursive: true });
  fs.writeFileSync(path.join(cyrillicRepo, ".git"), "gitdir: /mock\n");
  fs.writeFileSync(path.join(cyrillicRepo, "AGENTS.md"), "CYRILLIC_WORKSPACE_MARKER");

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: upstream.url, defaultModel: "hidden-model" } },
      modelRoutes: { coder: { upstream: "primary", model: "hidden-model" } },
      workspaceContext: { enabled: true, allowedRoots: [tmpDir] },
      mcpBridge: { enabled: false },
      auditLog: { enabled: false }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const relayUrl = `http://127.0.0.1:${addr.port}`;

    // 1. HTTP 200 JSON error payload is rejected by CLI and MCP (isError: true)
    await assert.rejects(
      () =>
        runAskCli(["--url", relayUrl, "--model", "coder", "INBAND_200_ERROR"], {
          isTTY: true,
          cwd: tmpDir,
          stdout: { write: () => {} },
          stderr: { write: () => {} }
        }),
      /Upstream overloaded/
    );

    const { createMcpHandler } = await import("../src/mcp.mjs");
    const mcpHandler = createMcpHandler({ relayUrl });
    const mcpErr = await mcpHandler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "relay_chat", arguments: { model: "coder", prompt: "INBAND_200_ERROR" } }
    });
    assert.equal(mcpErr.result.isError, true);
    assert.match(mcpErr.result.content[0].text, /Upstream overloaded/);

    // 2. Premature SSE EOF is rejected instead of returning truncated content as success
    await assert.rejects(
      () =>
        runAskCli(["--url", relayUrl, "--model", "coder", "--stream", "PREMATURE_SSE_EOF"], {
          isTTY: true,
          cwd: tmpDir,
          stdout: { write: () => {} },
          stderr: { write: () => {} }
        }),
      /ended prematurely|stream_premature_eof/i
    );

    // 3. Cyrillic workspace path encodes over x-relay-workspace-b64 and loads AGENTS.md cleanly
    let cyrOut = "";
    const wrappedFetch = async (url, init) => {
      capturedHeaders.push(init?.headers || {});
      return fetch(url, init);
    };
    assert.equal(
      await runAskCli(["--url", relayUrl, "--model", "coder", "--workspace", cyrillicRepo, "Hi"], {
        isTTY: true,
        cwd: tmpDir,
        stdout: { write: (s) => (cyrOut += s) },
        stderr: { write: () => {} },
        fetchImpl: wrappedFetch
      }),
      0
    );
    assert.equal(cyrOut.trim(), "OK");
    assert.equal(capturedHeaders.at(-1)["x-relay-workspace"], undefined);
    assert.ok(capturedHeaders.at(-1)["x-relay-workspace-b64"]);
    assert.match(capturedBodies.at(-1).messages[0].content, /CYRILLIC_WORKSPACE_MARKER/);

    // 4. MCP tool also supports Cyrillic workspace paths
    const mcpCyr = await mcpHandler({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "relay_chat", arguments: { model: "coder", workspace: cyrillicRepo, prompt: "Hi MCP" } }
    });
    assert.equal(mcpCyr.result.isError, undefined);
    assert.equal(mcpCyr.result.content[0].text, "OK");
    assert.match(capturedBodies.at(-1).messages[0].content, /CYRILLIC_WORKSPACE_MARKER/);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("client reports a clear diagnostic message when relay daemon is unreachable", async () => {
  await assert.rejects(
    () =>
      runAskCli(["--url", "http://127.0.0.1:1", "Hello"], {
        isTTY: true,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        fetchImpl: async () => {
          const err = new TypeError("fetch failed");
          err.cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
          throw err;
        }
      }),
    /Cannot reach llm-relay at http:\/\/127\.0\.0\.1:1 \(ECONNREFUSED\).*make status/
  );
});
