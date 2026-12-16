import path from "node:path";

import {
  DEFAULT_RELAY_URL,
  getRelayHealth,
  getRelayTools,
  listRelayModels,
  sendChatCompletion
} from "./client.mjs";

const SERVER_INFO = {
  name: "llm-relay",
  version: "0.1.3"
};

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const TOOLS = [
  {
    name: "relay_models",
    description:
      "Check local OpenAI-compatible relay daemon health, configured public model aliases, workspace doc settings, and bridged downstream MCP servers/tools (e.g. codegraph). Never exposes API keys.",
    inputSchema: {
      type: "object",
      properties: {
        connect_mcp: {
          type: "boolean",
          description: "If true, connect to downstream MCP servers to list their live tools.",
          default: true
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "relay_chat",
    description:
      "Send a coding, architecture, or multimodal message to the secondary model through the local OpenAI-compatible relay. Supports local PNG/JPEG/GIF/WebP images, UTF-8 code files, automatic AGENTS.md/CLAUDE.md workspace instructions, and downstream MCP tools such as codegraph.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "User message to send to the model."
        },
        messages: {
          type: "array",
          description: "Optional prior conversation turns ({ role, content }).",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["user", "assistant", "system"] },
              content: { type: "string" }
            },
            required: ["role", "content"]
          }
        },
        model: {
          type: "string",
          description: "Public model alias configured in the relay (e.g. 'coder', 'review', 'default').",
          default: "default"
        },
        effort: {
          type: "string",
          enum: ["auto", "off", "none", "minimal", "low", "medium", "high", "xhigh", "max"],
          description:
            "Optional reasoning effort override. Default is 'auto' (uses max if supported by route/upstream, otherwise xhigh)."
        },
        cache_key: {
          type: "string",
          description:
            "Optional prompt cache key override for upstream KV/prompt caching (or 'off' to disable). Default: auto-derived per route and static workspace context."
        },
        system: {
          type: "string",
          description: "Optional task-specific system instruction."
        },
        workspace: {
          type: "string",
          description:
            "Absolute path to the project/worktree directory. Loads AGENTS.md / CLAUDE.md and supplies default projectPath to downstream MCP servers like codegraph."
        },
        include_project_docs: {
          type: "boolean",
          description: "Load AGENTS.md / CLAUDE.md from workspace (default: true).",
          default: true
        },
        mcp_mode: {
          type: "string",
          enum: ["auto", "on", "off"],
          description: "Control downstream MCP tool bridge (e.g. codegraph) for this request.",
          default: "auto"
        },
        mcp_servers: {
          type: "array",
          description: "Optional list of specific downstream MCP server names to enable (e.g. ['codegraph']).",
          items: { type: "string" }
        },
        images: {
          type: "array",
          description:
            "Optional local image file paths (PNG/JPEG/GIF/WebP) or objects { path, detail }.",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  path: { type: "string" },
                  detail: { type: "string", enum: ["auto", "low", "high"] }
                },
                required: ["path"]
              }
            ]
          }
        },
        files: {
          type: "array",
          description: "Optional local UTF-8 code or text file paths to attach.",
          items: { type: "string" }
        },
        detail: {
          type: "string",
          enum: ["auto", "low", "high"],
          description: "Default vision detail level for attached images.",
          default: "auto"
        },
        temperature: {
          type: "number",
          description: "Optional sampling temperature."
        },
        max_tokens: {
          type: "integer",
          description: "Optional max output tokens."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "relay_review",
    description:
      "Request an independent code review from the secondary model via the local relay. Supports diffs, source files, screenshots/images, automatic AGENTS.md/CLAUDE.md project rules, and downstream MCP tools such as codegraph.",
    inputSchema: {
      type: "object",
      properties: {
        focus: {
          type: "string",
          description: "Review instructions, context, or specific questions."
        },
        diff: {
          type: "string",
          description: "Optional git diff or patch text to review."
        },
        workspace: {
          type: "string",
          description:
            "Absolute path to the project/worktree directory. Loads AGENTS.md / CLAUDE.md and enables codegraph lookups."
        },
        include_project_docs: {
          type: "boolean",
          description: "Load AGENTS.md / CLAUDE.md from workspace (default: true).",
          default: true
        },
        mcp_mode: {
          type: "string",
          enum: ["auto", "on", "off"],
          description: "Control downstream MCP tool bridge (e.g. codegraph) for this review.",
          default: "auto"
        },
        mcp_servers: {
          type: "array",
          description: "Optional list of specific downstream MCP server names to enable (e.g. ['codegraph']).",
          items: { type: "string" }
        },
        files: {
          type: "array",
          description: "Optional local source/spec file paths to include in the review packet.",
          items: { type: "string" }
        },
        images: {
          type: "array",
          description: "Optional screenshot/diagram paths (PNG/JPEG/GIF/WebP) for visual review.",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  path: { type: "string" },
                  detail: { type: "string", enum: ["auto", "low", "high"] }
                },
                required: ["path"]
              }
            ]
          }
        },
        model: {
          type: "string",
          description: "Model alias to use (default: 'review').",
          default: "review"
        },
        effort: {
          type: "string",
          enum: ["auto", "off", "none", "minimal", "low", "medium", "high", "xhigh", "max"],
          description:
            "Optional reasoning effort override. Default is 'auto' (uses max if supported by route/upstream, otherwise xhigh)."
        },
        cache_key: {
          type: "string",
          description:
            "Optional prompt cache key override for upstream KV/prompt caching (or 'off' to disable). Default: auto-derived per route and static workspace context."
        },
        detail: {
          type: "string",
          enum: ["auto", "low", "high"],
          default: "high"
        },
        max_tokens: {
          type: "integer",
          description: "Optional max output tokens."
        }
      },
      additionalProperties: false
    }
  }
];

function parseAllowedRoots(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function createMcpHandler(options = {}) {
  const relayUrl = options.relayUrl || process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL;
  const localToken = options.localToken || process.env.LLM_RELAY_LOCAL_TOKEN || "";
  const defaultWorkspace =
    options.defaultWorkspace || process.env.LLM_RELAY_DEFAULT_WORKSPACE || "";
  const allowedRoots =
    options.allowedRoots ?? parseAllowedRoots(process.env.LLM_RELAY_MCP_ALLOWED_ROOTS || "");
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  async function callTool(name, args = {}) {
    if (name === "relay_models") {
      const [health, models, tools] = await Promise.all([
        getRelayHealth({ relayUrl, fetchImpl }),
        listRelayModels({ relayUrl, localToken, fetchImpl }),
        getRelayTools({
          relayUrl,
          localToken,
          connect: args.connect_mcp !== false,
          fetchImpl
        }).catch(() => null)
      ]);
      const summary = {
        relayUrl,
        health,
        models: (models.data || []).map((m) => m.id),
        ...(tools
          ? {
              defaultEffort: tools.defaultEffort,
              routeEfforts: tools.modelRoutes,
              workspaceContext: tools.workspaceContext,
              mcpBridge: tools.mcpBridge,
              discoveredTools: tools.discovered
            }
          : {})
      };
      return {
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }]
      };
    }

    if (name === "relay_chat") {
      const result = await sendChatCompletion({
        relayUrl,
        localToken,
        model: args.model || "default",
        system: args.system || "",
        messages: args.messages || null,
        prompt: args.prompt || "",
        files: Array.isArray(args.files) ? args.files : [],
        images: Array.isArray(args.images) ? args.images : [],
        detail: args.detail || "auto",
        temperature: args.temperature,
        maxTokens: args.max_tokens,
        effort: args.effort || "",
        cacheKey: args.cache_key || "",
        workspace: args.workspace || defaultWorkspace,
        includeProjectDocs:
          typeof args.include_project_docs === "boolean" ? args.include_project_docs : undefined,
        mcpMode: args.mcp_mode || "",
        mcpServers: Array.isArray(args.mcp_servers) ? args.mcp_servers : [],
        allowedRoots,
        fetchImpl
      });
      const output =
        result.text && result.refusal
          ? `${result.text}\n\n[Refusal]: ${result.refusal}`
          : result.text || result.refusal || "(empty response)";
      return {
        content: [{ type: "text", text: output }]
      };
    }

    if (name === "relay_review") {
      const sections = [
        "Perform a thorough, concrete code review. Prioritize correctness bugs, security/data-loss risks, edge cases, and missing tests. Cite exact files/lines where possible."
      ];
      if (args.focus && String(args.focus).trim()) {
        sections.push(`Review focus:\n${String(args.focus).trim()}`);
      }
      if (args.diff && String(args.diff).trim()) {
        sections.push(`Diff:\n\`\`\`diff\n${String(args.diff)}\n\`\`\``);
      }

      const result = await sendChatCompletion({
        relayUrl,
        localToken,
        model: args.model || "review",
        prompt: sections.join("\n\n"),
        files: Array.isArray(args.files) ? args.files : [],
        images: Array.isArray(args.images) ? args.images : [],
        detail: args.detail || "high",
        maxTokens: args.max_tokens,
        effort: args.effort || "",
        cacheKey: args.cache_key || "",
        workspace: args.workspace || defaultWorkspace,
        includeProjectDocs:
          typeof args.include_project_docs === "boolean" ? args.include_project_docs : undefined,
        mcpMode: args.mcp_mode || "",
        mcpServers: Array.isArray(args.mcp_servers) ? args.mcp_servers : [],
        allowedRoots,
        fetchImpl
      });
      const output =
        result.text && result.refusal
          ? `${result.text}\n\n[Refusal]: ${result.refusal}`
          : result.text || result.refusal || "(empty response)";
      return {
        content: [{ type: "text", text: output }]
      };
    }

    throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC request" }
      };
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const method = msg.method;

    try {
      if (method === "initialize") {
        const protocolVersion =
          typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: {
              tools: {}
            },
            serverInfo: SERVER_INFO
          }
        };
      }

      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id: msg.id, result: {} };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: TOOLS }
        };
      }

      if (method === "tools/call") {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        try {
          const result = await callTool(toolName, toolArgs);
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result
          };
        } catch (toolErr) {
          if (toolErr?.rpcCode) {
            return {
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: toolErr.rpcCode, message: toolErr.message }
            };
          }
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Error: ${toolErr.message}` }]
            }
          };
        }
      }

      if (isNotification) return null;

      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${method}` }
      };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: err?.message || "Internal MCP server error" }
      };
    }
  };
}

export function startMcpStdioServer(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const handleMessage = createMcpHandler(options);

  let buffer = Buffer.alloc(0);
  let framing = "ndjson";

  function writeFrame(payload) {
    const json = JSON.stringify(payload);
    if (framing === "lsp") {
      const len = Buffer.byteLength(json, "utf8");
      stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      stdout.write(`${json}\n`);
    }
  }

  function dispatchRaw(rawJson) {
    // Dispatch concurrently so lightweight requests (ping, tools/list) never block
    // behind long-running relay_chat / relay_review model calls.
    Promise.resolve()
      .then(async () => {
        let msg;
        try {
          msg = JSON.parse(rawJson);
        } catch {
          writeFrame({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" }
          });
          return;
        }

        const reply = await handleMessage(msg);
        if (reply) {
          writeFrame(reply);
        }
      })
      .catch((err) => {
        try {
          stderr.write(`[llm-relay-mcp] dispatch error: ${err?.message || err}\n`);
        } catch {
          // Ignore stderr write errors.
        }
      });
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Support both standard MCP newline-delimited JSON and legacy Content-Length framing.
      const prefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii");
      if (/^Content-Length:/i.test(prefix)) {
        framing = "lsp";
        const sep = buffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const header = buffer.subarray(0, sep).toString("ascii");
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sep + 4);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const total = sep + 4 + length;
        if (buffer.length < total) return;
        const body = buffer.subarray(sep + 4, total).toString("utf8");
        buffer = buffer.subarray(total);
        dispatchRaw(body);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const line = buffer.subarray(0, newlineIdx).toString("utf8").trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      dispatchRaw(line);
    }
  }

  stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainBuffer();
  });

  stdin.resume();

  return {
    stop() {
      stdin.pause();
    }
  };
}
