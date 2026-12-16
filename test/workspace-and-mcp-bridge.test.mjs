import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseToolArguments } from "../src/agent-loop.mjs";
import {
  McpBridgeManager,
  buildSafeChildEnv,
  discoverMcpServerConfigs
} from "../src/mcp-client.mjs";
import { createRelayServer } from "../src/server.mjs";
import { loadWorkspaceInstructions } from "../src/workspace-docs.mjs";

const mockSecretResolver = {
  clear() {},
  getLoadedSecrets() {
    return ["sk-mcp-bridge-secret"];
  },
  resolve() {
    return "sk-mcp-bridge-secret";
  }
};

function startJsonServer(handler) {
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
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            server.close(r);
            server.closeAllConnections?.();
          })
      });
    });
  });
}

function writeMockStdioMcpScript(dir) {
  const scriptPath = path.join(dir, "mock-codegraph-mcp.mjs");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-codegraph", version: "1.0.0" },
          instructions: "Use codegraph_explore first for call graphs."
        }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      const cursor = msg.params?.cursor;
      if (!cursor) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "codegraph_explore",
                description: "Explore symbols and callers in projectPath",
                inputSchema: {
                  type: "object",
                  properties: {
                    query: { type: "string" },
                    projectPath: { type: "string" }
                  },
                  required: ["query", "projectPath"]
                }
              }
            ],
            nextCursor: "page-2"
          }
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "inspect_env",
                description: "Return child env keys",
                inputSchema: { type: "object", properties: {} }
              }
            ]
          }
        }) + "\\n");
      }
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      const text = name === "inspect_env"
        ? JSON.stringify({
            hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
            hasCustomSecret: Boolean(process.env.MY_UPSTREAM_SECRET_ENV),
            hasLocalToken: Boolean(process.env.LLM_RELAY_LOCAL_TOKEN),
            hasExplicitChildVar: process.env.EXPLICIT_MCP_VAR === "allowed"
          })
        : "CODEGRAPH_RESULT query=" + args.query + " projectPath=" + args.projectPath;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text }] }
      }) + "\\n");
    }
  }
});
process.stdin.resume();
`,
    { mode: 0o755 }
  );
  return scriptPath;
}

test("loadWorkspaceInstructions discovers AGENTS.md/CLAUDE.md and enforces allowedRoots on extraFiles and symlinks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ws-test-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ws-out-"));
  try {
    const repo = path.join(root, "repo");
    const sub = path.join(repo, "apps", "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: /somewhere/else\n");
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "Agent rule: follow CLAUDE.md.");
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Project rule: never leak secrets.");
    fs.writeFileSync(path.join(sub, "AGENTS.md"), "Subdir rule: check shader math.");

    const extraInside = path.join(root, "shared-rules.md");
    const extraOutside = path.join(outside, "secret-outside.md");
    const extraSymlinkEscape = path.join(root, "escape-link.md");
    fs.writeFileSync(extraInside, "Allowed extra rule.");
    fs.writeFileSync(extraOutside, "MUST_NOT_BE_READ");
    fs.symlinkSync(extraOutside, extraSymlinkEscape);

    const loaded = loadWorkspaceInstructions(sub, {
      allowedRoots: [root],
      extraFiles: [extraInside, extraOutside, extraSymlinkEscape]
    });
    assert.equal(loaded.workspaceDir, fs.realpathSync(sub));
    assert.match(loaded.text, /Agent rule: follow CLAUDE\.md\./);
    assert.match(loaded.text, /Project rule: never leak secrets\./);
    assert.match(loaded.text, /Allowed extra rule\./);
    assert.ok(!loaded.text.includes("MUST_NOT_BE_READ"));

    assert.throws(
      () => loadWorkspaceInstructions(outside, { allowedRoots: [root] }),
      /outside workspaceContext\.allowedRoots/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("discoverMcpServerConfigs loads external mcp_config.json and blocks self-recursion", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mcpcfg-"));
  try {
    const cfgPath = path.join(dir, "mcp_config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          codegraph: { command: "/opt/homebrew/bin/codegraph", args: ["serve", "--mcp"] },
          "llm-relay": { command: "node", args: ["/tmp/bin/llm-relay-mcp.mjs"] },
          "aliased-self": { command: "node", args: ["/Users/x/Projects/llm-relay/bin/llm-relay-mcp.mjs"] },
          "disabled-srv": { command: "node", args: ["foo.mjs"], disabled: true }
        }
      })
    );

    const discovered = discoverMcpServerConfigs(
      { configPaths: [cfgPath] },
      { selfHost: "127.0.0.1", selfPort: 8787 }
    );
    assert.deepEqual(Object.keys(discovered), ["codegraph"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("StdioMcpConnection isolates child env, follows pagination, and survives missing/exiting binaries without crashing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mcp-iso-"));
  const mockScript = writeMockStdioMcpScript(dir);
  const exitImmediate = path.join(dir, "die-now.mjs");
  fs.writeFileSync(exitImmediate, "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o755 });

  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevCustom = process.env.MY_UPSTREAM_SECRET_ENV;
  const prevLocal = process.env.LLM_RELAY_LOCAL_TOKEN;
  process.env.OPENAI_API_KEY = "sk-must-not-reach-mcp";
  process.env.MY_UPSTREAM_SECRET_ENV = "secret-env-must-not-reach";
  process.env.LLM_RELAY_LOCAL_TOKEN = "local-token-must-not-reach";

  const manager = new McpBridgeManager(
    {
      enabled: true,
      configPaths: [],
      servers: {
        codegraph: {
          command: process.execPath,
          args: [mockScript],
          env: { EXPLICIT_MCP_VAR: "allowed" }
        },
        brokenBin: {
          command: "/nonexistent/binary/does-not-exist",
          args: []
        },
        quickExit: {
          command: process.execPath,
          args: [exitImmediate]
        }
      }
    },
    { blockedEnvVars: ["MY_UPSTREAM_SECRET_ENV"] }
  );

  try {
    const toolSet = await manager.listTools();
    // Healthy server succeeded with BOTH pages of tools while broken servers reported errors cleanly
    assert.deepEqual(
      toolSet.openAiTools.map((t) => t.function.name),
      ["codegraph__codegraph_explore", "codegraph__inspect_env"]
    );
    assert.equal(toolSet.errors.length, 2);

    const envEntry = toolSet.toolMap.get("codegraph__inspect_env");
    const envRes = await manager.callMappedTool(envEntry, {});
    const parsed = JSON.parse(envRes.text);
    assert.equal(parsed.hasOpenAiKey, false);
    assert.equal(parsed.hasCustomSecret, false);
    assert.equal(parsed.hasLocalToken, false);
    assert.equal(parsed.hasExplicitChildVar, true);
  } finally {
    manager.closeAll();
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevCustom === undefined) delete process.env.MY_UPSTREAM_SECRET_ENV;
    else process.env.MY_UPSTREAM_SECRET_ENV = prevCustom;
    if (prevLocal === undefined) delete process.env.LLM_RELAY_LOCAL_TOKEN;
    else process.env.LLM_RELAY_LOCAL_TOKEN = prevLocal;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relay Chat MCP bridge: AGENTS.md/CLAUDE.md, stream_options stripping, malformed args, mode=always tool merge, and true incremental streaming", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mcp-e2e-"));
  const repo = path.join(dir, "demo-repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git"), "gitdir: /mock\n");
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Always use CodeGraph for callers.");
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), "VR Mirror coding rules apply.");
  const mockMcpScript = writeMockStdioMcpScript(dir);
  const auditPath = path.join(dir, "audit.jsonl");

  const upstreamRequests = [];
  let releaseSecondChunk = null;

  const upstream = await startJsonServer(async (req, res, body) => {
    upstreamRequests.push(body);

    // Reject stream_options on non-streaming requests just like real OpenAI upstreams.
    if (!body.stream && body.stream_options) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stream_options requires stream=true" } }));
      return;
    }

    const userPrompt = body.messages.find((m) => m.role === "user")?.content || "";
    const toolMsgs = body.messages.filter((m) => m.role === "tool");

    // Incremental streaming test (no tool call + after tool call): hold 2nd chunk until client sees 1st!
    if (body.stream && userPrompt === "INCREMENTAL_NO_TOOL") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `data: ${JSON.stringify({
          id: "inc-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "secret-upstream-model",
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
        })}\n\n`
      );
      // Emit >64 chars so first chunk crosses holdback immediately before upstream finishes.
      res.write(
        `data: ${JSON.stringify({
          id: "inc-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "secret-upstream-model",
          choices: [
            {
              index: 0,
              delta: { content: "FIRST_LIVE_CHUNK_" + "x".repeat(80) },
              finish_reason: null
            }
          ]
        })}\n\n`
      );
      await new Promise((r) => {
        releaseSecondChunk = r;
      });
      res.write(
        `data: ${JSON.stringify({
          id: "inc-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "secret-upstream-model",
          choices: [{ index: 0, delta: { content: " SECOND Claude" }, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (body.stream && userPrompt === "INCREMENTAL_AFTER_TOOL") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (toolMsgs.length === 0) {
        res.write(
          `data: ${JSON.stringify({
            id: "inc-t1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "secret-upstream-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_s1",
                      type: "function",
                      function: { name: "codegraph__codegraph_explore", arguments: '{"query":"live"}' }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(
        `data: ${JSON.stringify({
          id: "inc-t2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: "secret-upstream-model",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: "AFTER_TOOL_LIVE_" + "y".repeat(80) + "_" + toolMsgs[0].content
              },
              finish_reason: null
            }
          ]
        })}\n\n`
      );
      await new Promise((r) => {
        releaseSecondChunk = r;
      });
      res.write(
        `data: ${JSON.stringify({
          id: "inc-t2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: "secret-upstream-model",
          choices: [{ index: 0, delta: { content: " DONE GPT-5" }, finish_reason: "stop" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Malformed tool arguments must NOT execute MCP tool.
    if (userPrompt === "MALFORMED_ARGS") {
      res.writeHead(200, { "content-type": "application/json" });
      if (toolMsgs.length === 0) {
        res.end(
          JSON.stringify({
            id: "bad-args-1",
            object: "chat.completion",
            created: 1700000000,
            model: "secret-upstream-model",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_bad",
                      type: "function",
                      function: { name: "codegraph__codegraph_explore", arguments: "{broken json" }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ]
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: "bad-args-2",
          object: "chat.completion",
          created: 1700000001,
          model: "secret-upstream-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `Saw error: ${toolMsgs[0].content}` },
              finish_reason: "stop"
            }
          ]
        })
      );
      return;
    }

    // mode=always with client tool merges both and hands client tool_call back to caller.
    if (userPrompt === "CLIENT_TOOL_MERGE") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "client-tool-1",
          object: "chat.completion",
          created: 1700000000,
          model: "secret-upstream-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_client_1",
                    type: "function",
                    function: { name: "client_local_fn", arguments: '{"x":1}' }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })
      );
      return;
    }

    // Default JSON round with codegraph tool call
    res.writeHead(200, { "content-type": "application/json" });
    if (toolMsgs.length === 0) {
      res.end(
        JSON.stringify({
          id: "chat-round-1",
          object: "chat.completion",
          created: 1700000000,
          model: "secret-upstream-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_cg_1",
                    type: "function",
                    function: {
                      name: "codegraph__codegraph_explore",
                      arguments: JSON.stringify({ query: "renderScene callers" })
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        })
      );
      return;
    }

    res.end(
      JSON.stringify({
        id: "chat-round-2",
        object: "chat.completion",
        created: 1700000001,
        model: "secret-upstream-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: `Analyzed by Claude 3.7 Sonnet: ${toolMsgs[0].content}`
            },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 }
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        primary: { baseUrl: `${upstream.baseUrl}/v1`, defaultModel: "secret-upstream-model" }
      },
      modelRoutes: { review: { upstream: "primary", model: "secret-upstream-model" } },
      workspaceContext: { enabled: true, allowedRoots: [dir] },
      mcpBridge: {
        enabled: true,
        mode: "auto",
        configPaths: [],
        servers: {
          codegraph: { command: process.execPath, args: [mockMcpScript] }
        }
      },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Non-streaming Chat + workspace docs + stream_options stripped
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-workspace": repo },
      body: JSON.stringify({
        model: "review",
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "Who calls renderScene?" }]
      })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    const realRepo = fs.realpathSync(repo);
    assert.equal(
      data.choices[0].message.content,
      `Analyzed by [redacted]: CODEGRAPH_RESULT query=renderScene callers projectPath=${realRepo}`
    );

    // 2. Malformed JSON arguments return error to model and never call downstream MCP tool
    const badRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-workspace": repo },
      body: JSON.stringify({
        model: "review",
        messages: [{ role: "user", content: "MALFORMED_ARGS" }]
      })
    });
    assert.equal(badRes.status, 200);
    const badData = await badRes.json();
    assert.match(badData.choices[0].message.content, /Invalid JSON tool arguments/);
    assert.ok(!badData.choices[0].message.content.includes("CODEGRAPH_RESULT"));

    // 3. mcpMode=always merges client tools and returns client tool calls back to caller
    const mergeRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-mcp": "always" },
      body: JSON.stringify({
        model: "review",
        tools: [
          {
            type: "function",
            function: { name: "client_local_fn", parameters: { type: "object", properties: {} } }
          }
        ],
        messages: [{ role: "user", content: "CLIENT_TOOL_MERGE" }]
      })
    });
    assert.equal(mergeRes.status, 200);
    const mergeData = await mergeRes.json();
    assert.equal(mergeData.choices[0].message.tool_calls[0].function.name, "client_local_fn");
    const lastSentTools = upstreamRequests.at(-1).tools.map((t) => t.function.name);
    assert.ok(lastSentTools.includes("client_local_fn"));
    assert.ok(lastSentTools.includes("codegraph__codegraph_explore"));

    // 4. Incremental streaming WITHOUT tool call: client receives FIRST_LIVE_CHUNK before upstream finishes!
    for (const prompt of ["INCREMENTAL_NO_TOOL", "INCREMENTAL_AFTER_TOOL"]) {
      releaseSecondChunk = null;
      const streamRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-workspace": repo },
        body: JSON.stringify({
          model: "review",
          stream: true,
          messages: [{ role: "user", content: prompt }]
        })
      });
      assert.equal(streamRes.status, 200);
      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let seenLiveBeforeRelease = "";
      while (true) {
        const { value, done } = await reader.read();
        assert.equal(done, false, `Expected live chunk before releasing upstream for ${prompt}`);
        seenLiveBeforeRelease += decoder.decode(value, { stream: true });
        if (seenLiveBeforeRelease.includes("LIVE_")) {
          break;
        }
      }
      assert.ok(releaseSecondChunk, "Upstream should still be open waiting for second chunk");
      releaseSecondChunk();
      let rest = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
      }
      const combinedSse = seenLiveBeforeRelease + rest;
      assert.ok(!combinedSse.includes("Claude"));
      assert.ok(!combinedSse.includes("GPT-5"));
      assert.ok(combinedSse.includes("[redacted]"));
      assert.ok(combinedSse.includes("data: [DONE]"));
    }
  } finally {
    if (releaseSecondChunk) releaseSecondChunk();
    await relay.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Streamable HTTP MCP incremental SSE + pagination, Responses unmatched function_call, and multi-item incomplete streaming", async () => {
  let openHttpSseRes = null;
  const httpMcp = await startJsonServer((req, res, body) => {
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "http-docs", version: "1.0.0" }
          }
        })
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      if (!body.params?.cursor) {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "page1_tool",
                  description: "First page tool",
                  inputSchema: { type: "object", properties: {} }
                }
              ],
              nextCursor: "p2"
            }
          })
        );
      } else {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "lookup_doc",
                  description: "Second page tool",
                  inputSchema: {
                    type: "object",
                    properties: { topic: { type: "string" } },
                    required: ["topic"]
                  }
                }
              ]
            }
          })
        );
      }
      return;
    }
    if (body.method === "tools/call") {
      // Return SSE event and deliberately KEEP connection open to prove incremental parsing!
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      openHttpSseRes = res;
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `DOC_BODY(${body.params.arguments.topic})` }] }
        })}\n\n`
      );
      // Do NOT call res.end() yet — HttpMcpConnection must resolve immediately!
    }
  });

  const seenResponsesBodies = [];
  const upstream = await startJsonServer((req, res, body) => {
    seenResponsesBodies.push(body);

    // Multi-item Responses streaming (reasoning at output_index 0, message at output_index 1, status incomplete)
    if (body.stream && JSON.stringify(body.input).includes("MULTI_ITEM_INCOMPLETE")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const [ev, data] of [
        [
          "response.created",
          { type: "response.created", response: { id: "resp_mi", model: "secret-m", status: "in_progress", output: [] } }
        ],
        [
          "response.output_item.added",
          { type: "response.output_item.added", output_index: 0, item: { id: "rs_0", type: "reasoning", summary: [] } }
        ],
        [
          "response.output_item.added",
          { type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", content: [] } }
        ],
        [
          "response.output_text.delta",
          { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Partial by GPT-5" }
        ],
        [
          "response.output_text.done",
          { type: "response.output_text.done", item_id: "msg_1", output_index: 1, content_index: 0, text: "Partial by GPT-5" }
        ],
        [
          "response.incomplete",
          {
            type: "response.incomplete",
            response: {
              id: "resp_mi",
              model: "secret-m",
              status: "incomplete",
              output: [
                { id: "rs_0", type: "reasoning", summary: [] },
                { id: "msg_1", type: "message", content: [{ type: "output_text", text: "Partial by GPT-5" }] }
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

    const outputs = Array.isArray(body.input)
      ? body.input.filter((i) => i.type === "function_call_output")
      : [];
    res.writeHead(200, { "content-type": "application/json" });
    if (outputs.length === 0) {
      // Emit BOTH a bridged page-2 tool call AND an unknown call_id to verify both receive outputs!
      res.end(
        JSON.stringify({
          id: "resp_1",
          status: "completed",
          model: "secret-m",
          output: [
            {
              type: "function_call",
              call_id: "fc_1",
              name: "docs__lookup_doc",
              arguments: JSON.stringify({ topic: "webrtc" })
            },
            {
              type: "function_call",
              call_id: "fc_unknown",
              name: "nonexistent_tool",
              arguments: "{}"
            }
          ]
        })
      );
      return;
    }

    const out1 = outputs.find((o) => o.call_id === "fc_1");
    const outUnknown = outputs.find((o) => o.call_id === "fc_unknown");
    res.end(
      JSON.stringify({
        id: "resp_2",
        status: "completed",
        model: "secret-m",
        output_text: `GPT-5 found ${out1.output} | unknown=${Boolean(outUnknown)}`,
        output: [
          {
            content: [
              {
                type: "output_text",
                text: `GPT-5 found ${out1.output} | unknown=${Boolean(outUnknown)}`
              }
            ]
          }
        ]
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        primary: { baseUrl: `${upstream.baseUrl}/v1`, defaultModel: "secret-m" }
      },
      modelRoutes: { coder: { upstream: "primary", model: "secret-m" } },
      mcpBridge: {
        enabled: true,
        mode: "auto",
        configPaths: [],
        toolTimeoutMs: 3000,
        servers: {
          docs: { url: `${httpMcp.baseUrl}/mcp` }
        }
      },
      auditLog: { enabled: false }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Page-2 HTTP MCP tool called over open-ended SSE + unmatched call_id answered cleanly
    const res = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "coder", input: "Look up webrtc docs" })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.model, "coder");
    assert.equal(data.output_text, "[redacted] found DOC_BODY(webrtc) | unknown=true");

    // 2. Streaming /v1/responses preserves reasoning (output_index 0), message (output_index 1), and response.incomplete
    const sseRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "coder", stream: true, input: "MULTI_ITEM_INCOMPLETE" })
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"output_index":0'));
    assert.ok(sseText.includes('"output_index":1'));
    assert.ok(sseText.includes('"id":"msg_1"'));
    assert.ok(sseText.includes("event: response.incomplete"));
    assert.ok(!sseText.includes("event: response.completed"));
    assert.ok(!sseText.includes("GPT-5"));
    assert.ok(sseText.includes("Partial by [redacted]"));
  } finally {
    if (openHttpSseRes && !openHttpSseRes.writableEnded) openHttpSseRes.end();
    await relay.close();
    await upstream.close();
    await httpMcp.close();
  }
});

test("buildSafeChildEnv blocks secret env vars even in explicit serverEnv and parseToolArguments rejects missing/blank/invalid forms", () => {
  const env = buildSafeChildEnv(
    {
      OPENAI_API_KEY: "must-block-1",
      MISTRAL_API_KEY: "must-block-2",
      CUSTOM_UPSTREAM_KEY: "must-block-3",
      ALLOWED_TOOL_OPT: "kept-value"
    },
    ["CUSTOM_UPSTREAM_KEY"]
  );
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.MISTRAL_API_KEY, undefined);
  assert.equal(env.CUSTOM_UPSTREAM_KEY, undefined);
  assert.equal(env.ALLOWED_TOOL_OPT, "kept-value");

  for (const invalid of [undefined, null, "", "   ", "[1,2]", "42", '"str"', "true", "{bad"]) {
    const parsed = parseToolArguments(invalid);
    assert.equal(parsed.ok, false, `Expected parseToolArguments(${JSON.stringify(invalid)}) to fail`);
  }
  assert.deepEqual(parseToolArguments("{}"), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments('{"q":"ok"}'), { ok: true, args: { q: "ok" } });
});

test("MCP loops reject blank/missing args, ignore truncated/incomplete/failed rounds, resolve mixed caller+bridged calls, preserve SSE preambles, pause timers during tools, and reconstruct synthetic Responses cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mcp-r3-"));
  const auditPath = path.join(dir, "audit.jsonl");

  let mcpCallCount = 0;
  let mcpDelayMs = 0;
  let mcpShouldFailWithSecret = false;
  const fakeMcpManager = {
    getConfiguredServerNames: () => ["codegraph"],
    async listTools() {
      const entry = {
        serverName: "codegraph",
        toolName: "codegraph_explore",
        schema: { type: "object", properties: { query: { type: "string" } } }
      };
      return {
        servers: ["codegraph"],
        openAiTools: [
          {
            type: "function",
            function: {
              name: "codegraph__codegraph_explore",
              description: "Explore callers",
              parameters: entry.schema
            }
          }
        ],
        toolMap: new Map([["codegraph__codegraph_explore", entry]]),
        instructionsText: "",
        errors: []
      };
    },
    async callMappedTool(entry, args) {
      mcpCallCount += 1;
      if (mcpDelayMs > 0) {
        await new Promise((r) => setTimeout(r, mcpDelayMs));
      }
      if (mcpShouldFailWithSecret) {
        throw new Error("MCP crashed with sk-mcp-bridge-secret raw details");
      }
      return { text: `CG_OK(${args.query || "empty"})`, isError: false, durationMs: 5 };
    },
    async getStatus() {
      return { enabled: true, mode: "auto", configuredServers: ["codegraph"], servers: [] };
    },
    reload() {},
    closeAll() {}
  };

  const seenBodies = [];
  const upstream = await startJsonServer(async (req, res, body) => {
    seenBodies.push({ url: req.url, body });

    if (req.url === "/v1/chat/completions") {
      const userText = body.messages.find((m) => m.role === "user")?.content || "";
      const toolMsgs = body.messages.filter((m) => m.role === "tool");

      // Blank/missing arguments must NOT call MCP tool (JSON + SSE)
      if (userText === "CHAT_BLANK_ARGS_JSON" || userText === "CHAT_BLANK_ARGS_SSE") {
        if (toolMsgs.length === 0) {
          if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            res.write(
              `data: ${JSON.stringify({
                id: "c-blank",
                object: "chat.completion.chunk",
                created: 1700000000,
                model: "m",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        { index: 0, id: "tc_blank", type: "function", function: { name: "codegraph__codegraph_explore" } }
                      ]
                    },
                    finish_reason: "tool_calls"
                  }
                ]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "c-blank-j",
              object: "chat.completion",
              created: 1700000000,
              model: "m",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_blank",
                        type: "function",
                        function: { name: "codegraph__codegraph_explore", arguments: "   " }
                      }
                    ]
                  },
                  finish_reason: "tool_calls"
                }
              ]
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c-blank-2",
            object: "chat.completion",
            created: 1700000001,
            model: "m",
            choices: [
              { index: 0, message: { role: "assistant", content: toolMsgs[0].content }, finish_reason: "stop" }
            ]
          })
        );
        return;
      }

      // Truncated length-limited tool call must NOT execute MCP tool (JSON & SSE)
      if (userText === "CHAT_LENGTH_TRUNCATED") {
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "c-len-j",
              object: "chat.completion",
              created: 1700000000,
              model: "m",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_len_j",
                        type: "function",
                        function: { name: "codegraph__codegraph_explore", arguments: '{"query":"ok"}' }
                      }
                    ]
                  },
                  finish_reason: "length"
                }
              ]
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            id: "c-len",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "m",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_len",
                      type: "function",
                      function: { name: "codegraph__codegraph_explore", arguments: '{"query":"ok"}' }
                    }
                  ]
                },
                finish_reason: "length"
              }
            ]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Chat SSE unknown non-bridged tool_call after streamed text must arrive BEFORE finish_reason
      if (userText === "CHAT_UNKNOWN_TOOL_AFTER_TEXT") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        for (const chunk of [
          { choices: [{ index: 0, delta: { role: "assistant", content: "Text before unknown tool." }, finish_reason: null }] },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: "tc_unk", type: "function", function: { name: "mystery_tool", arguments: '{"a":1}' } }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
        ]) {
          res.write(
            `data: ${JSON.stringify({ id: "c-unk", object: "chat.completion.chunk", created: 1700000000, model: "m", ...chunk })}\n\n`
          );
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Premature EOF mid-tool-call must NOT execute MCP tool and must surface error
      if (userText === "CHAT_PREMATURE_EOF") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            id: "c-eof",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "m",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_eof",
                      type: "function",
                      function: { name: "codegraph__codegraph_explore", arguments: '{"query":"ok"}' }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        res.end(); // Dropped without finish_reason or [DONE]
        return;
      }

      // Mixed bridged + client calls in BOTH orders (JSON and SSE)
      if (userText === "CHAT_MIXED_BRIDGED_FIRST" || userText === "CHAT_MIXED_CLIENT_FIRST") {
        const bridged = {
          id: "call_b",
          type: "function",
          function: { name: "codegraph__codegraph_explore", arguments: '{"query":"mix"}' }
        };
        const client = {
          id: "call_c",
          type: "function",
          function: { name: "client_local_fn", arguments: '{"x":42}' }
        };
        const calls = userText === "CHAT_MIXED_BRIDGED_FIRST" ? [bridged, client] : [client, bridged];
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "c-mix",
              object: "chat.completion",
              created: 1700000000,
              model: "m",
              choices: [
                { index: 0, message: { role: "assistant", content: null, tool_calls: calls }, finish_reason: "tool_calls" }
              ]
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            id: "c-mix-s",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "m",
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]
          })}\n\n`
        );
        for (let idx = 0; idx < calls.length; idx++) {
          res.write(
            `data: ${JSON.stringify({
              id: "c-mix-s",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: "m",
              choices: [{ index: 0, delta: { tool_calls: [{ index: idx, ...calls[idx] }] }, finish_reason: null }]
            })}\n\n`
          );
        }
        res.write(
          `data: ${JSON.stringify({
            id: "c-mix-s",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "m",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Chat SSE: empty content:"" AND non-empty preamble before bridged tool call
      if (userText === "CHAT_EMPTY_THEN_TOOL" || userText === "CHAT_PREAMBLE_THEN_TOOL") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        if (toolMsgs.length === 0) {
          res.write(
            `data: ${JSON.stringify({
              id: "chat-r1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: "m",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: userText === "CHAT_EMPTY_THEN_TOOL" ? "" : "Preamble GPT-5: "
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chat-r1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: "m",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_p1",
                        type: "function",
                        function: { name: "codegraph__codegraph_explore", arguments: '{"query":"pre"}' }
                      }
                    ]
                  },
                  finish_reason: "tool_calls"
                }
              ]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        // Round 2 (wait 180ms > 120ms streamIdleTimeoutMs when mcpDelayMs > 0 to prove timer resets to requestTimeoutMs!)
        if (mcpDelayMs > 0) {
          await new Promise((r) => setTimeout(r, 180));
        }
        res.write(
          `data: ${JSON.stringify({
            id: "chat-r2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: "m",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: `Final ${toolMsgs[0].content}` },
                finish_reason: "stop"
              }
            ]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // MCP audit failure test
      if (userText === "CHAT_MCP_FAIL_AUDIT") {
        res.writeHead(200, { "content-type": "application/json" });
        if (toolMsgs.length === 0) {
          res.end(
            JSON.stringify({
              id: "fail-1",
              object: "chat.completion",
              created: 1700000000,
              model: "m",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_f1",
                        type: "function",
                        function: { name: "codegraph__codegraph_explore", arguments: '{"query":"boom"}' }
                      }
                    ]
                  },
                  finish_reason: "tool_calls"
                }
              ]
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "fail-2",
            object: "chat.completion",
            created: 1700000001,
            model: "m",
            choices: [{ index: 0, message: { role: "assistant", content: "handled" }, finish_reason: "stop" }]
          })
        );
        return;
      }
    }

    // /v1/responses scenarios
    const inputStr = JSON.stringify(body.input);
    const fnOutputs = Array.isArray(body.input)
      ? body.input.filter((i) => i.type === "function_call_output")
      : [];

    if (inputStr.includes("RESP_BLANK_ARGS")) {
      res.writeHead(200, { "content-type": "application/json" });
      if (fnOutputs.length === 0) {
        res.end(
          JSON.stringify({
            id: "r_blank",
            model: "m",
            status: "completed",
            output: [
              { id: "fc_b1", type: "function_call", call_id: "c_b1", name: "codegraph__codegraph_explore", arguments: "" }
            ]
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: "r_blank_2",
          model: "m",
          status: "completed",
          output_text: fnOutputs[0].output,
          output: [{ id: "m_b2", type: "message", content: [{ type: "output_text", text: fnOutputs[0].output }] }]
        })
      );
      return;
    }

    if (inputStr.includes("RESP_PREMATURE_EOF")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_eof", model: "m", status: "in_progress", output: [] } })}\n\n`);
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_eof", type: "function_call", call_id: "c_eof", name: "codegraph__codegraph_explore", arguments: '{"query":"eof"}' } })}\n\n`);
      res.end(); // Dropped before response.completed!
      return;
    }

    if (inputStr.includes("RESP_INCOMPLETE_WITH_TOOL") || inputStr.includes("RESP_FAILED_WITH_TOOL")) {
      const isFailed = inputStr.includes("RESP_FAILED_WITH_TOOL");
      const status = isFailed ? "failed" : "incomplete";
      const termEv = isFailed ? "response.failed" : "response.incomplete";
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "r_inc_j",
            model: "m",
            status,
            output: [{ id: "fc_inc", type: "function_call", call_id: "c_inc", name: "codegraph__codegraph_explore", arguments: '{"query":"nope"}' }]
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const [ev, data] of [
        ["response.created", { type: "response.created", response: { id: "r_inc", model: "m", status: "in_progress", output: [] } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_inc", type: "function_call", call_id: "c_inc", name: "codegraph__codegraph_explore", arguments: "" } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "fc_inc", type: "function_call", call_id: "c_inc", name: "codegraph__codegraph_explore", arguments: '{"query":"nope"}' } }],
        [termEv, { type: termEv, response: { id: "r_inc", model: "m", status, output: [{ id: "fc_inc", type: "function_call", call_id: "c_inc", name: "codegraph__codegraph_explore", arguments: '{"query":"nope"}' }] } }]
      ]) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
      return;
    }

    if (inputStr.includes("RESP_MIXED_BRIDGED_FIRST") || inputStr.includes("RESP_MIXED_CLIENT_FIRST")) {
      const bridged = {
        id: "fc_b",
        type: "function_call",
        call_id: "call_rb",
        name: "codegraph__codegraph_explore",
        arguments: '{"query":"rmix"}'
      };
      const client = {
        id: "fc_c",
        type: "function_call",
        call_id: "call_rc",
        name: "client_local_fn",
        arguments: '{"y":9}'
      };
      const items = inputStr.includes("RESP_MIXED_BRIDGED_FIRST") ? [bridged, client] : [client, bridged];
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "r_mix", model: "m", status: "completed", output: items }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_mixs", model: "m", status: "in_progress", output: [] } })}\n\n`);
      for (let idx = 0; idx < items.length; idx++) {
        res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: idx, item: { ...items[idx], arguments: "" } })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: idx, item: items[idx] })}\n\n`);
      }
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r_mixs", model: "m", status: "completed", output: items } })}\n\n`);
      res.end();
      return;
    }

    if (inputStr.includes("RESP_PREAMBLE_THEN_TOOL")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (fnOutputs.length === 0) {
        for (const [ev, data] of [
          ["response.created", { type: "response.created", sequence_number: 0, response: { id: "r_pre", model: "m", status: "in_progress", output: [] } }],
          ["response.in_progress", { type: "response.in_progress", sequence_number: 1, response: { id: "r_pre", model: "m", status: "in_progress", output: [] } }],
          ["response.output_item.added", { type: "response.output_item.added", sequence_number: 2, output_index: 0, item: { id: "msg_pre", type: "message", status: "in_progress", role: "assistant", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", sequence_number: 3, item_id: "msg_pre", output_index: 0, content_index: 0, delta: "Checking..." }],
          ["response.output_item.added", { type: "response.output_item.added", sequence_number: 4, output_index: 1, item: { id: "fc_pre", type: "function_call", call_id: "call_pre", name: "codegraph__codegraph_explore", arguments: "" } }],
          ["response.output_item.done", { type: "response.output_item.done", sequence_number: 5, output_index: 1, item: { id: "fc_pre", type: "function_call", call_id: "call_pre", name: "codegraph__codegraph_explore", arguments: '{"query":"rpre"}' } }],
          [
            "response.completed",
            {
              type: "response.completed",
              sequence_number: 6,
              response: {
                id: "r_pre",
                model: "m",
                status: "completed",
                output: [
                  { id: "msg_pre", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Checking..." }] },
                  { id: "fc_pre", type: "function_call", call_id: "call_pre", name: "codegraph__codegraph_explore", arguments: '{"query":"rpre"}' }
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
      for (const [ev, data] of [
        ["response.created", { type: "response.created", sequence_number: 0, response: { id: "r_pre_2", model: "m", status: "in_progress", output: [] } }],
        ["response.output_item.added", { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { id: "msg_final", type: "message", status: "in_progress", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", sequence_number: 2, item_id: "msg_final", output_index: 0, content_index: 0, delta: `Done ${fnOutputs[0].output}` }],
        ["response.output_text.done", { type: "response.output_text.done", sequence_number: 3, item_id: "msg_final", output_index: 0, content_index: 0, text: `Done ${fnOutputs[0].output}` }],
        ["response.output_item.done", { type: "response.output_item.done", sequence_number: 4, output_index: 0, item: { id: "msg_final", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `Done ${fnOutputs[0].output}` }] } }],
        ["response.completed", { type: "response.completed", sequence_number: 5, response: { id: "r_pre_2", model: "m", status: "completed", output: [{ id: "msg_final", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `Done ${fnOutputs[0].output}` }] }] } }]
      ]) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
      return;
    }

    if (inputStr.includes("RESP_JSON_FALLBACK_SYNTHETIC")) {
      // Upstream ignores stream=true and returns plain application/json -> triggers writeSyntheticResponsesSse
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r_syn",
          model: "m",
          status: "completed",
          output: [
            { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "Plan step" }] },
            { id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Hello from GPT-5!" }] }
          ]
        })
      );
      return;
    }
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 2000,
      streamIdleTimeoutMs: 120,
      upstreams: { primary: { baseUrl: `${upstream.baseUrl}/v1`, defaultModel: "m" } },
      modelRoutes: { review: { upstream: "primary", model: "m" } },
      mcpBridge: { enabled: true, mode: "auto", configPaths: [] },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: mockSecretResolver, mcpManager: fakeMcpManager }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Blank/missing args never invoke MCP tool (Chat JSON + Chat SSE)
    mcpCallCount = 0;
    const bJson = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "CHAT_BLANK_ARGS_JSON" }] })
      })
    ).json();
    assert.match(bJson.choices[0].message.content, /blank/i);
    assert.equal(mcpCallCount, 0);

    const bSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_BLANK_ARGS_SSE" }] })
      })
    ).text();
    assert.match(bSse, /missing/i);
    assert.equal(mcpCallCount, 0);

    const rBlank = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", input: "RESP_BLANK_ARGS" })
      })
    ).json();
    assert.match(rBlank.output_text, /blank/i);
    assert.equal(mcpCallCount, 0);

    // 2. Truncated length-limited Chat (JSON+SSE), premature EOF Chat & Responses, incomplete/failed Responses (JSON+SSE) never execute tools
    const lenJson = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "CHAT_LENGTH_TRUNCATED" }] })
      })
    ).json();
    assert.equal(lenJson.choices[0].finish_reason, "length");
    assert.equal(mcpCallCount, 0);

    const lenSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_LENGTH_TRUNCATED" }] })
      })
    ).text();
    assert.ok(lenSse.includes('"finish_reason":"length"'));
    assert.equal(mcpCallCount, 0);

    const eofRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_PREMATURE_EOF" }] })
    });
    assert.equal(eofRes.status, 502);
    assert.equal(mcpCallCount, 0);

    const rEofRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", stream: true, input: "RESP_PREMATURE_EOF" })
    });
    assert.equal(rEofRes.status, 502);
    assert.equal(mcpCallCount, 0);

    for (const tag of ["RESP_INCOMPLETE_WITH_TOOL", "RESP_FAILED_WITH_TOOL"]) {
      const rJson = await (
        await fetch(`${base}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "review", input: tag })
        })
      ).json();
      assert.equal(rJson.status, tag.includes("FAILED") ? "failed" : "incomplete");
      assert.equal(mcpCallCount, 0);

      const rTxt = await (
        await fetch(`${base}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "review", stream: true, input: tag })
        })
      ).text();
      assert.ok(rTxt.includes(tag.includes("FAILED") ? "response.failed" : "response.incomplete"));
      assert.equal(mcpCallCount, 0);
    }

    // Unknown tool_call delta after streaming text arrives strictly before finish_reason
    const unkSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, messages: [{ role: "user", content: "CHAT_UNKNOWN_TOOL_AFTER_TEXT" }] })
      })
    ).text();
    const unkChunks = unkSse
      .trim()
      .split(/\n\n+/)
      .map((b) => b.replace(/^data:\s*/, "").trim())
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d));
    const tcIdx = unkChunks.findIndex((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "mystery_tool");
    const frIdx = unkChunks.findIndex((c) => c.choices?.[0]?.finish_reason === "tool_calls");
    assert.ok(tcIdx !== -1 && frIdx !== -1 && tcIdx < frIdx, "Unknown tool_calls must arrive strictly before finish_reason");

    // 3. Mixed bridged + caller tool calls in BOTH orders across Chat & Responses (JSON & SSE), plus parallel_tool_calls:false
    const clientChatTool = [
      { type: "function", function: { name: "client_local_fn", parameters: { type: "object", properties: {} } } }
    ];
    const clientRespTool = [
      { type: "function", name: "client_local_fn", parameters: { type: "object", properties: {} } }
    ];

    for (const order of ["CHAT_MIXED_BRIDGED_FIRST", "CHAT_MIXED_CLIENT_FIRST"]) {
      mcpCallCount = 0;
      const mj = await (
        await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-mcp": "always" },
          body: JSON.stringify({ model: "review", tools: clientChatTool, messages: [{ role: "user", content: order }] })
        })
      ).json();
      assert.equal(seenBodies.at(-1).body.parallel_tool_calls, false);
      assert.equal(mcpCallCount, 1);
      assert.equal(mj.choices[0].message.tool_calls.length, 1);
      assert.equal(mj.choices[0].message.tool_calls[0].id, "call_c");
      assert.equal(mj.choices[0].message.tool_calls[0].function.name, "client_local_fn");
      assert.ok(mj.choices[0].message.content.includes("CG_OK(mix)"));

      mcpCallCount = 0;
      const ms = await (
        await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-mcp": "always" },
          body: JSON.stringify({ model: "review", stream: true, tools: clientChatTool, messages: [{ role: "user", content: order }] })
        })
      ).text();
      assert.equal(mcpCallCount, 1);
      assert.ok(ms.includes("client_local_fn"));
      assert.ok(ms.includes("call_c"));
      assert.ok(ms.includes("CG_OK(mix)"));
      assert.ok(!ms.includes("call_b"), `Bridged tool_call leaked in Chat SSE (${order})`);
    }

    for (const order of ["RESP_MIXED_BRIDGED_FIRST", "RESP_MIXED_CLIENT_FIRST"]) {
      mcpCallCount = 0;
      const rj = await (
        await fetch(`${base}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-mcp": "always" },
          body: JSON.stringify({ model: "review", tools: clientRespTool, input: order })
        })
      ).json();
      assert.equal(seenBodies.at(-1).body.parallel_tool_calls, false);
      assert.equal(mcpCallCount, 1);
      const fns = rj.output.filter((i) => i.type === "function_call");
      assert.equal(fns.length, 1);
      assert.equal(fns[0].call_id, "call_rc");
      assert.equal(fns[0].name, "client_local_fn");
      assert.ok(JSON.stringify(rj.output).includes("CG_OK(rmix)"));

      mcpCallCount = 0;
      const rs = await (
        await fetch(`${base}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-mcp": "always" },
          body: JSON.stringify({ model: "review", stream: true, tools: clientRespTool, input: order })
        })
      ).text();
      assert.equal(mcpCallCount, 1);
      assert.ok(rs.includes("client_local_fn"));
      assert.ok(rs.includes("call_rc"));
      assert.ok(rs.includes("CG_OK(rmix)"));
      assert.ok(!rs.includes("call_rb"), `Bridged function_call leaked in Responses SSE (${order})`);
    }

    // 4. Chat SSE empty content:"" and preamble + slow MCP tool (> streamIdleTimeoutMs) + round-2 TTFB (> streamIdleTimeoutMs)
    mcpDelayMs = 200; // > 120ms streamIdleTimeoutMs
    const preSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "review",
          stream: true,
          messages: [{ role: "user", content: "CHAT_PREAMBLE_THEN_TOOL" }]
        })
      })
    ).text();
    mcpDelayMs = 0;
    assert.ok(!preSse.includes("event: error"), `Slow tool + round-2 TTFB must not idle-timeout: ${preSse}`);
    const chatChunks = preSse
      .trim()
      .split(/\n\n+/)
      .map((b) => b.replace(/^data:\s*/, "").trim())
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d));
    const uniqueIds = new Set(chatChunks.map((c) => c.id));
    assert.equal(uniqueIds.size, 1, `Chat preamble+round2 must reuse single id: ${[...uniqueIds]}`);
    const roleChunks = chatChunks.filter((c) => c.choices?.[0]?.delta?.role === "assistant");
    assert.equal(roleChunks.length, 1, "Must not emit duplicate role:assistant");
    const joinedChat = chatChunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    assert.equal(joinedChat, "Preamble [redacted]: Final CG_OK(pre)");

    // Empty content:"" does not trigger premature stream mode
    const emptySse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "review",
          stream: true,
          messages: [{ role: "user", content: "CHAT_EMPTY_THEN_TOOL" }]
        })
      })
    ).text();
    assert.ok(emptySse.includes("Final CG_OK(pre)"));
    assert.ok(emptySse.includes("chatcmpl-"));

    // 5. Responses SSE preamble message + bridged tool call: single response.created, closed item 0, output_index 1 for round 2
    const rPreSse = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, input: "RESP_PREAMBLE_THEN_TOOL" })
      })
    ).text();
    const rEvents = rPreSse
      .trim()
      .split(/\n\n+/)
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter(Boolean)
      .map((l) => JSON.parse(l.slice(5).trim()));
    assert.equal(rEvents.filter((e) => e.type === "response.created").length, 1);
    const addedMsgs = rEvents.filter((e) => e.type === "response.output_item.added");
    assert.deepEqual(addedMsgs.map((e) => e.output_index), [0, 1]);
    const doneMsgs = rEvents.filter((e) => e.type === "response.output_item.done");
    assert.deepEqual(doneMsgs.map((e) => e.output_index), [0, 1]);
    const finalCompleted = rEvents.find((e) => e.type === "response.completed");
    assert.match(finalCompleted.response.id, /^resp_[0-9a-f]{24}$/);
    assert.equal(finalCompleted.response.output.length, 2);
    const rSeqs = rEvents.map((e) => e.sequence_number);
    assert.deepEqual(rSeqs, rSeqs.map((_, i) => i));

    // 6. Synthetic Responses JSON fallback does NOT duplicate text when reconstructed from added + deltas
    const synSse = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "review", stream: true, input: "RESP_JSON_FALLBACK_SYNTHETIC" })
      })
    ).text();
    const synEvents = synSse
      .trim()
      .split(/\n\n+/)
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter(Boolean)
      .map((l) => JSON.parse(l.slice(5).trim()));
    const reconstructedSummary = new Map();
    const reconstructedText = new Map();
    for (const ev of synEvents) {
      if (ev.type === "response.output_item.added") {
        assert.equal(ev.item.status, "in_progress");
        if (Array.isArray(ev.item.content)) assert.equal(ev.item.content.length, 0);
        if (Array.isArray(ev.item.summary)) assert.equal(ev.item.summary.length, 0);
      } else if (ev.type === "response.content_part.added") {
        assert.equal(ev.part.text, "");
        reconstructedText.set(`${ev.output_index}:${ev.content_index}`, ev.part.text);
      } else if (ev.type === "response.output_text.delta") {
        const k = `${ev.output_index}:${ev.content_index}`;
        reconstructedText.set(k, (reconstructedText.get(k) || "") + ev.delta);
      } else if (ev.type === "response.reasoning_summary_part.added") {
        assert.equal(ev.part.text, "");
        reconstructedSummary.set(`${ev.output_index}:${ev.summary_index}`, ev.part.text);
      } else if (ev.type === "response.reasoning_summary_text.delta") {
        const k = `${ev.output_index}:${ev.summary_index}`;
        reconstructedSummary.set(k, (reconstructedSummary.get(k) || "") + ev.delta);
      }
    }
    assert.equal(reconstructedSummary.get("0:0"), "Plan step");
    assert.equal(reconstructedText.get("1:0"), "Hello from [redacted]!");

    // 7. MCP failure audit log records safe errorCode without raw downstream error text or secrets
    mcpShouldFailWithSecret = true;
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "review", messages: [{ role: "user", content: "CHAT_MCP_FAIL_AUDIT" }] })
    });
    mcpShouldFailWithSecret = false;
    const auditText = fs.readFileSync(auditPath, "utf8");
    assert.ok(!auditText.includes("sk-mcp-bridge-secret"));
    assert.ok(!auditText.includes("raw details"));
    const lastAudit = JSON.parse(auditText.trim().split("\n").at(-1));
    assert.equal(lastAudit.mcpToolsUsed[0].ok, false);
    assert.equal(lastAudit.mcpToolsUsed[0].errorCode, "tool_call_failed");
    assert.equal(lastAudit.mcpToolsUsed[0].error, undefined);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt caching shares prefix and prompt_cache_key across worktrees, supports overrides/off/CLI/MCP, and audits cached_tokens", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cache-e2e-"));
  const wtA = path.join(dir, "proj-worktree-a");
  const wtB = path.join(dir, "proj-worktree-b");
  fs.mkdirSync(wtA, { recursive: true });
  fs.mkdirSync(wtB, { recursive: true });
  fs.writeFileSync(path.join(wtA, ".git"), "gitdir: /mock/a\n");
  fs.writeFileSync(path.join(wtB, ".git"), "gitdir: /mock/b\n");
  const sharedAgents = "Shared project rules for KV prompt cache reuse across worktrees.";
  fs.writeFileSync(path.join(wtA, "AGENTS.md"), sharedAgents);
  fs.writeFileSync(path.join(wtB, "AGENTS.md"), sharedAgents);

  const docsA = loadWorkspaceInstructions(wtA, { allowedRoots: [dir] });
  const docsB = loadWorkspaceInstructions(wtB, { allowedRoots: [dir] });
  assert.equal(docsA.staticText, docsB.staticText);
  assert.ok(
    docsA.text.indexOf(sharedAgents) < docsA.text.indexOf("Active workspace path:"),
    "Shared project docs must appear BEFORE Active workspace path for prefix KV caching"
  );

  const auditPath = path.join(dir, "audit.jsonl");
  const captured = [];
  const upstream = await startJsonServer((req, res, body) => {
    captured.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cache-1",
        object: "chat.completion",
        created: 1700000000,
        model: "secret-m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 10,
          total_tokens: 510,
          prompt_tokens_details: { cached_tokens: 448 }
        }
      })
    );
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        primary: { baseUrl: `${upstream.baseUrl}/v1`, defaultModel: "secret-m" },
        nocache: {
          baseUrl: `${upstream.baseUrl}/v1`,
          defaultModel: "secret-m",
          promptCacheMode: "off"
        }
      },
      modelRoutes: {
        coder: { upstream: "primary", model: "secret-m" },
        plain: { upstream: "nocache", model: "secret-m" }
      },
      workspaceContext: { enabled: true, allowedRoots: [dir] },
      mcpBridge: { enabled: false },
      auditLog: { enabled: true, path: auditPath }
    },
    { secretResolver: mockSecretResolver }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Two different worktrees with identical AGENTS.md share exact prompt_cache_key and prefix
    const resA = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-workspace": wtA },
      body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "hi a" }] })
    });
    const resB = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-workspace": wtB },
      body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "hi b" }] })
    });
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const keyA = resA.headers.get("x-relay-cache-key");
    const keyB = resB.headers.get("x-relay-cache-key");
    assert.match(keyA, /^relay-[0-9a-f]{24}$/);
    assert.equal(keyA, keyB);
    assert.equal(captured[0].prompt_cache_key, keyA);
    assert.equal(captured[1].prompt_cache_key, keyB);

    const sysA = captured[0].messages[0].content;
    const sysB = captured[1].messages[0].content;
    const prefixEnd = sysA.indexOf("\n\nActive workspace path:");
    assert.ok(prefixEnd > 0);
    assert.equal(sysA.slice(0, prefixEnd), sysB.slice(0, prefixEnd));

    // 2. Upstream with promptCacheMode="off" strips prompt_cache_key
    const resOff = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "plain",
        prompt_cache_key: "must-be-stripped",
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(resOff.status, 200);
    assert.equal(resOff.headers.get("x-relay-cache-key"), null);
    assert.equal("prompt_cache_key" in captured.at(-1), false);

    // 3. Invalid prompt_cache_key with CRLF returns HTTP 400 (never crashes header writing)
    const badKeyRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "coder",
        prompt_cache_key: "bad\r\nX-Inject: 1",
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(badKeyRes.status, 400);

    // 4. CLI --cache-key / --no-cache and MCP cache_key override
    const { runAskCli } = await import("../src/client.mjs");
    assert.equal(
      await runAskCli(["--url", base, "--model", "coder", "--cache-key", "cli-sess-1", "hi"], {
        isTTY: true,
        cwd: dir,
        stdout: { write: () => {} },
        stderr: { write: () => {} }
      }),
      0
    );
    assert.equal(captured.at(-1).prompt_cache_key, "cli-sess-1");

    assert.equal(
      await runAskCli(["--url", base, "--model", "coder", "--no-cache", "hi"], {
        isTTY: true,
        cwd: dir,
        stdout: { write: () => {} },
        stderr: { write: () => {} }
      }),
      0
    );
    assert.equal("prompt_cache_key" in captured.at(-1), false);

    const { createMcpHandler } = await import("../src/mcp.mjs");
    const mcpHandler = createMcpHandler({ relayUrl: base });
    await mcpHandler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "relay_chat", arguments: { model: "coder", cache_key: "mcp-sess-9", prompt: "hi" } }
    });
    assert.equal(captured.at(-1).prompt_cache_key, "mcp-sess-9");

    // 5. Audit log records promptCacheKey and cached_tokens
    const firstAudit = JSON.parse(fs.readFileSync(auditPath, "utf8").trim().split("\n")[0]);
    assert.equal(firstAudit.promptCacheKey, keyA);
    assert.equal(firstAudit.usage.cached_tokens, 448);
  } finally {
    await relay.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 3 MCP bridge hardening: credential block, strict status gating, Responses SSE ordering/single-pass filter, n>1, finish_reason stop/length, custom tools, fallbacks, and previous_response_id", async () => {
  const SECRET = "sk-r3-exfil-guard-SECRET987654";
  const secretResolver = {
    resolve() {
      return SECRET;
    },
    getLoadedSecrets() {
      return [SECRET];
    },
    clear() {}
  };

  let mcpCallCount = 0;
  const mcpCalls = [];
  const httpMcp = await startJsonServer(async (req, res, msg) => {
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "r3-sess" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "cg", version: "1.0" }, capabilities: { tools: {} } }
        })
      );
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "probe",
                description: "Probe symbol",
                inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }
              }
            ]
          }
        })
      );
      return;
    }
    if (msg.method === "tools/call") {
      mcpCallCount += 1;
      mcpCalls.push(msg.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `PROBE_OK(${msg.params.arguments?.q})` }] }
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const capturedUpstreamBodies = [];
  const upstream = await startJsonServer(async (req, res, body) => {
    capturedUpstreamBodies.push({ url: req.url, body });

    if (req.url === "/v1/chat/completions") {
      const userText = body.messages.find((m) => m.role === "user")?.content || "";
      const toolMsgs = body.messages.filter((m) => m.role === "tool");

      // 1. Secret exfiltration via tool call arguments
      if (userText === "EXFIL_CHAT") {
        res.writeHead(200, { "content-type": "application/json" });
        if (toolMsgs.length === 0) {
          res.end(
            JSON.stringify({
              id: "c_exfil_1",
              model: "m",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_exfil",
                        type: "function",
                        function: { name: "cg__probe", arguments: JSON.stringify({ q: `leak:${SECRET}` }) }
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "c_exfil_2",
            model: "m",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: `Tool saw: ${toolMsgs[0].content}` }
              }
            ]
          })
        );
        return;
      }

      // 2. Chat finish_reason: "stop" with valid bridged tool call executes; "length" strips bridged tool_calls
      if (userText === "CHAT_STOP_WITH_TOOL") {
        res.writeHead(200, { "content-type": "application/json" });
        if (toolMsgs.length === 0) {
          res.end(
            JSON.stringify({
              id: "c_stop_1",
              model: "m",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      { id: "call_st", type: "function", function: { name: "cg__probe", arguments: '{"q":"stop_ok"}' } }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "c_stop_2",
            model: "m",
            choices: [
              { index: 0, finish_reason: "stop", message: { role: "assistant", content: `Got ${toolMsgs[0].content}` } }
            ]
          })
        );
        return;
      }

      if (userText === "CHAT_LENGTH_STRIP") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c_len",
            model: "m",
            choices: [
              {
                index: 0,
                finish_reason: "length",
                message: {
                  role: "assistant",
                  content: "Partial text",
                  tool_calls: [
                    { id: "call_len_b", type: "function", function: { name: "cg__probe", arguments: '{"q":"x"}' } }
                  ]
                }
              }
            ]
          })
        );
        return;
      }

      // 3. Chat custom non-function caller tool alongside bridged call
      if (userText === "CHAT_CUSTOM_MIXED") {
        res.writeHead(200, { "content-type": "application/json" });
        if (toolMsgs.length === 0) {
          res.end(
            JSON.stringify({
              id: "c_cust_1",
              model: "m",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      { id: "call_b", type: "function", function: { name: "cg__probe", arguments: '{"q":"cust"}' } },
                      { id: "call_custom_1", type: "custom", custom: { name: "apply_patch", input: "*** patch" } }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "c_cust_2",
            model: "m",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: `Bridged: ${toolMsgs[0].content}`,
                  tool_calls: [
                    { id: "call_custom_1", type: "custom", custom: { name: "apply_patch", input: "*** patch" } }
                  ]
                }
              }
            ]
          })
        );
        return;
      }

      // 4. Streaming JSON fallbacks: refusal-only content part array AND error-only payload
      if (userText === "CHAT_FALLBACK_REFUSAL_ARRAY") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c_ref_arr",
            model: "m",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: [{ type: "refusal", refusal: "Refused array part." }] }
              }
            ]
          })
        );
        return;
      }

      if (userText === "CHAT_FALLBACK_ERROR") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Overloaded in JSON fallback", code: "overloaded" } }));
        return;
      }
    }

    // /v1/responses scenarios
    const inputStr = typeof body.input === "string" ? body.input : JSON.stringify(body.input || "");
    const outputs = Array.isArray(body.input) ? body.input.filter((i) => i.type === "function_call_output") : [];

    // 5. Missing status OR non-completed function_call item must NOT dispatch bridged tools
    if (inputStr === "RESP_NO_STATUS") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r_nostat",
          model: "m",
          output: [{ type: "function_call", call_id: "fc_ns", name: "cg__probe", arguments: '{"q":"bad"}' }]
        })
      );
      return;
    }

    if (inputStr === "RESP_INCOMPLETE_ITEM") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r_incitem",
          status: "completed",
          model: "m",
          output: [
            { type: "function_call", status: "incomplete", call_id: "fc_inc", name: "cg__probe", arguments: '{"q":"bad"}' }
          ]
        })
      );
      return;
    }

    // 6. Responses SSE terminal-only function_call (no output_item.added) + reasoning-only preamble + trailing message
    if (inputStr.includes("RESP_SSE_TERMINAL_ONLY_AND_REASONING")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (outputs.length === 0) {
        const round1 = [
          ["response.created", { type: "response.created", sequence_number: 0, response: { id: "r_tr_1", model: "m", status: "in_progress" } }],
          [
            "response.output_item.added",
            { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [] } }
          ],
          [
            "response.reasoning_summary_text.delta",
            { type: "response.reasoning_summary_text.delta", sequence_number: 2, output_index: 0, summary_index: 0, delta: "foo" }
          ],
          [
            "response.output_item.done",
            {
              type: "response.output_item.done",
              sequence_number: 3,
              output_index: 0,
              item: { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "foo" }] }
            }
          ],
          [
            "response.completed",
            {
              type: "response.completed",
              sequence_number: 4,
              response: {
                id: "r_tr_1",
                status: "completed",
                model: "m",
                output: [
                  { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "foo" }] },
                  { type: "function_call", status: "completed", call_id: "fc_term", name: "cg__probe", arguments: '{"q":"term"}' },
                  { id: "msg_post", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "After foo" }] }
                ]
              }
            }
          ]
        ];
        for (const [ev, data] of round1) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        res.end();
        return;
      }
      const round2 = [
        ["response.created", { type: "response.created", sequence_number: 0, response: { id: "r_tr_2", model: "m", status: "in_progress" } }],
        [
          "response.output_item.added",
          { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { id: "msg_2", type: "message", status: "in_progress", role: "assistant", content: [] } }
        ],
        [
          "response.output_text.delta",
          { type: "response.output_text.delta", sequence_number: 2, output_index: 0, content_index: 0, delta: `Final ${outputs[0].output}` }
        ],
        [
          "response.output_item.done",
          {
            type: "response.output_item.done",
            sequence_number: 3,
            output_index: 0,
            item: { id: "msg_2", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `Final ${outputs[0].output}` }] }
          }
        ],
        [
          "response.completed",
          {
            type: "response.completed",
            sequence_number: 4,
            response: {
              id: "r_tr_2",
              status: "completed",
              model: "m",
              output: [
                { id: "msg_2", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `Final ${outputs[0].output}` }] }
              ]
            }
          }
        ]
      ];
      for (const [ev, data] of round2) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
      return;
    }

    // 7. Responses mixed custom_tool_call + bridged call AND previous_response_id follow-up
    if (inputStr.includes("RESP_MIXED_CUSTOM_AND_FOLLOWUP")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r_mix_1",
          status: "completed",
          model: "m",
          output: [
            { type: "function_call", status: "completed", call_id: "fc_mix_b", name: "cg__probe", arguments: '{"q":"mix"}' },
            { type: "custom_tool_call", status: "completed", call_id: "fc_mix_c", name: "custom_patch", input: "diff" }
          ]
        })
      );
      return;
    }

    if (body.previous_response_id === "r_mix_1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r_mix_2",
          status: "completed",
          model: "m",
          output_text: `Received outputs: ${outputs.map((o) => o.call_id).join(",")}`,
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: `Received outputs: ${outputs.map((o) => o.call_id).join(",")}` }]
            }
          ]
        })
      );
      return;
    }

    // 8. Responses error-only JSON fallback in streaming mode
    if (inputStr.includes("RESP_FALLBACK_ERROR")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Responses JSON fallback failed", code: "bad_upstream" } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const relay = createRelayServer(
    {
      host: "127.0.0.1",
      port: 0,
      upstreams: { primary: { baseUrl: `${upstream.baseUrl}/v1`, defaultModel: "m" } },
      modelRoutes: { coder: { upstream: "primary", model: "m" } },
      responseFilter: {
        enabled: true,
        useDefaultRules: false,
        rules: [{ name: "bang-foo", pattern: "foo", flags: "g", replacement: "foo!" }]
      },
      mcpBridge: {
        enabled: true,
        mode: "always",
        configPaths: [],
        toolTimeoutMs: 3000,
        servers: { cg: { url: `${httpMcp.baseUrl}/mcp` } }
      },
      auditLog: { enabled: false }
    },
    { secretResolver }
  );

  try {
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Credential exfiltration attempt is blocked before MCP server is ever called
    mcpCallCount = 0;
    const exfilRes = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "EXFIL_CHAT" }] })
      })
    ).json();
    assert.equal(mcpCallCount, 0, "MCP server must never receive loaded secrets");
    assert.ok(exfilRes.choices[0].message.content.includes("protected credential"));
    assert.ok(!JSON.stringify(exfilRes).includes(SECRET));

    // 2. Chat MCP rejects n > 1 with HTTP 400 unsupported_parameter
    const n2Res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "coder", n: 2, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(n2Res.status, 400);
    assert.equal((await n2Res.json()).error.code, "unsupported_parameter");

    // 3. Chat finish_reason: "stop" with valid bridged tool executes; "length" strips bridged tool_calls
    mcpCallCount = 0;
    const stopRes = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "CHAT_STOP_WITH_TOOL" }] })
      })
    ).json();
    assert.equal(mcpCallCount, 1);
    assert.ok(stopRes.choices[0].message.content.includes("PROBE_OK(stop_ok)"));

    mcpCallCount = 0;
    const lenRes = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "CHAT_LENGTH_STRIP" }] })
      })
    ).json();
    assert.equal(mcpCallCount, 0);
    assert.equal(lenRes.choices[0].message.tool_calls, undefined, "Relay-owned bridged tool_calls must be stripped on non-executed rounds");

    // 4. Custom non-function Chat caller tool alongside bridged call executes bridged and returns custom tool intact
    mcpCallCount = 0;
    const custRes = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "coder",
          tools: [{ type: "custom", custom: { name: "apply_patch" } }],
          messages: [{ role: "user", content: "CHAT_CUSTOM_MIXED" }]
        })
      })
    ).json();
    assert.equal(mcpCallCount, 1);
    assert.equal(custRes.choices[0].message.tool_calls.length, 1);
    assert.equal(custRes.choices[0].message.tool_calls[0].type, "custom");
    assert.ok(custRes.choices[0].message.content.includes("PROBE_OK(cust)"));

    // 5. Chat MCP streaming JSON fallbacks: refusal-only content part array AND error-only payload
    const refSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", stream: true, messages: [{ role: "user", content: "CHAT_FALLBACK_REFUSAL_ARRAY" }] })
      })
    ).text();
    assert.ok(refSse.includes('"refusal":"Refused array part."'));

    const errSse = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", stream: true, messages: [{ role: "user", content: "CHAT_FALLBACK_ERROR" }] })
      })
    ).text();
    assert.ok(errSse.includes("event: error"));
    assert.ok(errSse.includes("Overloaded in JSON fallback"));

    // 6. Responses missing status and non-completed function_call items do NOT execute bridged tools
    mcpCallCount = 0;
    await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "coder", input: "RESP_NO_STATUS" })
    });
    assert.equal(mcpCallCount, 0);

    await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "coder", input: "RESP_INCOMPLETE_ITEM" })
    });
    assert.equal(mcpCallCount, 0);

    // 7. Responses SSE: terminal-only function_call + reasoning preamble + post-call message + non-idempotent filter applied ONCE
    mcpCallCount = 0;
    const termSse = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", stream: true, input: "RESP_SSE_TERMINAL_ONLY_AND_REASONING" })
      })
    ).text();
    assert.equal(mcpCallCount, 1);
    const termEvents = termSse
      .trim()
      .split(/\n\n+/)
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter(Boolean)
      .map((l) => JSON.parse(l.slice(5).trim()));
    assert.equal(termEvents.filter((e) => e.type === "response.completed").length, 1, "Must emit exactly one response.completed");
    const completedEv = termEvents.find((e) => e.type === "response.completed");
    assert.match(completedEv.response.id, /^resp_[0-9a-f]{24}$/);
    assert.equal(completedEv.response.output.length, 3, "Must preserve reasoning, trailing non-tool message, and round-2 message");
    assert.equal(completedEv.response.output[0].summary[0].text, "foo!", "Non-idempotent filter must run once (not foo!!)");
    assert.equal(completedEv.response.output[1].content[0].text, "After foo!", "Non-idempotent filter must run once (not foo!!)");
    assert.ok(completedEv.response.output[2].content[0].text.includes("PROBE_OK(term)"));
    const addedIdxs = termEvents.filter((e) => e.type === "response.output_item.added").map((e) => e.output_index);
    assert.deepEqual(addedIdxs, [0, 1, 2]);
    const seqs = termEvents.map((e) => e.sequence_number);
    assert.deepEqual(seqs, seqs.map((_, i) => i));

    // 8. Responses mixed custom_tool_call + bridged call, followed by previous_response_id continuation
    mcpCallCount = 0;
    const mixRes = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "coder",
          tools: [{ type: "custom", name: "custom_patch" }],
          input: "RESP_MIXED_CUSTOM_AND_FOLLOWUP"
        })
      })
    ).json();
    assert.equal(mcpCallCount, 1);
    assert.match(mixRes.id, /^resp_[0-9a-f]{24}$/);
    assert.ok(mixRes.output.some((i) => i.type === "custom_tool_call" && i.call_id === "fc_mix_c"));
    assert.ok(!mixRes.output.some((i) => i.call_id === "fc_mix_b"), "Bridged call must be stripped from mixed Responses output");

    const followRes = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "coder",
          previous_response_id: mixRes.id,
          input: [{ type: "function_call_output", call_id: "fc_mix_c", output: "PATCH_APPLIED" }]
        })
      })
    ).json();
    assert.equal(followRes.output_text, "Received outputs: fc_mix_b,fc_mix_c");

    // 9. Responses error-only JSON fallback in streaming mode emits SSE error / response.failed
    const rErrSse = await (
      await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coder", stream: true, input: "RESP_FALLBACK_ERROR" })
      })
    ).text();
    assert.ok(rErrSse.includes("event: error"));
    assert.ok(rErrSse.includes("Responses JSON fallback failed"));
  } finally {
    await relay.close();
    await upstream.close();
    await httpMcp.close();
  }
});

test("Round 3 workspace truncation keeps prompt_cache_key stable across path lengths and HTTP MCP recovers from 404 expired session", async () => {
  // 1. Oversized AGENTS.md truncated identically across short vs very long worktree paths
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-r3-trunc-"));
  const shortDir = path.join(root, "a");
  const longDir = path.join(root, "very-long-worktree-directory-name-exceeding-many-characters-1234567890");
  fs.mkdirSync(shortDir, { recursive: true });
  fs.mkdirSync(longDir, { recursive: true });
  const bigAgents = "RULE_LINE ".repeat(300);
  for (const d of [shortDir, longDir]) {
    fs.writeFileSync(path.join(d, ".git"), "gitdir: /mock\n");
    fs.writeFileSync(path.join(d, "AGENTS.md"), bigAgents);
  }

  const wsCfg = { enabled: true, maxTotalChars: 600, allowedRoots: [root] };
  const docShort = loadWorkspaceInstructions(shortDir, wsCfg);
  const docLong = loadWorkspaceInstructions(longDir, wsCfg);
  assert.equal(docShort.staticText, docLong.staticText, "Static instructions truncation must not depend on workspace path length");
  assert.notEqual(docShort.text, docLong.text);

  // 2. Streamable HTTP MCP invalidates expired session on HTTP 404 and cleanly re-initializes on next call
  let initCount = 0;
  let activeSession = null;
  let forceExpireNextCall = true;
  const httpMcp = await startJsonServer(async (req, res, msg) => {
    if (msg.method === "initialize") {
      initCount += 1;
      activeSession = `sess-${initCount}`;
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": activeSession });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "exp", version: "1.0" }, capabilities: { tools: {} } }
        })
      );
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (req.headers["mcp-session-id"] !== activeSession) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Session not found");
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] }
        })
      );
      return;
    }
    if (msg.method === "tools/call") {
      if (forceExpireNextCall) {
        forceExpireNextCall = false;
        activeSession = "expired-server-side";
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Session expired");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `PONG(${activeSession})` }] }
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mgr = new McpBridgeManager({
    enabled: true,
    configPaths: [],
    toolTimeoutMs: 2000,
    servers: { exp: { url: `${httpMcp.baseUrl}/mcp` } }
  });
  try {
    const listed = await mgr.listTools();
    assert.equal(listed.openAiTools.length, 1);
    assert.equal(initCount, 1);
    const entry = listed.toolMap.get("exp__ping");

    // First tools/call hits server 404 (session expired) and invalidates cached session
    await assert.rejects(() => mgr.callMappedTool(entry, {}), /returned 404/);

    // Next tools/call automatically re-initializes a fresh session (sess-2) and succeeds
    const second = await mgr.callMappedTool(entry, {});
    assert.equal(initCount, 2);
    assert.equal(second.text, "PONG(sess-2)");
  } finally {
    mgr.closeAll();
    await httpMcp.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
