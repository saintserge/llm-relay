import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expandHome } from "./config.mjs";

export const DEFAULT_MCP_CONFIG_PATHS = [
  path.join(os.homedir(), ".config", "llm-relay", "mcp_config.json")
];

const CLIENT_INFO = {
  name: "llm-relay-client",
  version: "0.1.4"
};

const PROTOCOL_VERSION = "2025-03-26";
const MAX_TOOL_LIST_PAGES = 100;

const SAFE_CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "NO_COLOR",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE"
];

export function buildSafeChildEnv(serverEnv = {}, blockedEnvVars = []) {
  const blockedUpper = new Set(
    [
      "LLM_RELAY_LOCAL_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY",
      "MISTRAL_API_KEY",
      "XAI_API_KEY",
      ...(Array.isArray(blockedEnvVars) ? blockedEnvVars : [])
    ].map((k) => String(k).toUpperCase())
  );

  const env = {};
  for (const key of SAFE_CHILD_ENV_ALLOWLIST) {
    if (blockedUpper.has(key.toUpperCase())) continue;
    if (typeof process.env[key] === "string") {
      env[key] = process.env[key];
    }
  }

  if (serverEnv && typeof serverEnv === "object") {
    for (const [k, v] of Object.entries(serverEnv)) {
      const key = String(k);
      if (blockedUpper.has(key.toUpperCase())) continue;
      if (v !== undefined && v !== null) {
        env[key] = String(v);
      }
    }
  }
  return env;
}

function isSelfRelayServer(name, entry, selfHost, selfPort) {
  const lowerName = String(name || "").toLowerCase();
  if (lowerName === "llm-relay" || lowerName === "openai-relay") return true;

  const args = Array.isArray(entry?.args) ? entry.args.map(String) : [];
  const cmd = String(entry?.command || "");
  if (
    cmd.includes("llm-relay-mcp") ||
    cmd.includes("openai-relay-mcp") ||
    args.some((a) => a.includes("llm-relay-mcp") || a.includes("openai-relay-mcp"))
  ) {
    return true;
  }

  const rawUrl = entry?.url || entry?.serverUrl;
  if (typeof rawUrl === "string" && selfPort) {
    try {
      const parsed = new URL(rawUrl);
      const localHosts = new Set(["127.0.0.1", "localhost", selfHost]);
      if (localHosts.has(parsed.hostname) && Number(parsed.port) === Number(selfPort)) {
        return true;
      }
    } catch {
      // Ignore malformed URL here; validated when connecting.
    }
  }

  return false;
}

export function discoverMcpServerConfigs(mcpBridgeConfig = {}, options = {}) {
  const selfHost = options.selfHost || "127.0.0.1";
  const selfPort = options.selfPort || 0;
  const excludeSet = new Set(
    (Array.isArray(mcpBridgeConfig.excludeServers)
      ? mcpBridgeConfig.excludeServers
      : ["llm-relay"]
    ).map((s) => String(s).toLowerCase())
  );
  const includeSet =
    Array.isArray(mcpBridgeConfig.includeServers) && mcpBridgeConfig.includeServers.length > 0
      ? new Set(mcpBridgeConfig.includeServers.map((s) => String(s).toLowerCase()))
      : null;

  const merged = {};
  const configPaths = Array.isArray(mcpBridgeConfig.configPaths)
    ? mcpBridgeConfig.configPaths
    : DEFAULT_MCP_CONFIG_PATHS;

  for (const rawPath of configPaths) {
    const resolved = expandHome(rawPath);
    if (!resolved || !fs.existsSync(resolved)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
      const servers = parsed?.mcpServers;
      if (servers && typeof servers === "object") {
        for (const [name, entry] of Object.entries(servers)) {
          if (!entry || typeof entry !== "object" || entry.disabled === true) continue;
          merged[name] = { ...entry, _source: resolved };
        }
      }
    } catch {
      // Skip unreadable external MCP configs rather than crashing the relay.
    }
  }

  if (mcpBridgeConfig.servers && typeof mcpBridgeConfig.servers === "object") {
    for (const [name, entry] of Object.entries(mcpBridgeConfig.servers)) {
      if (!entry || typeof entry !== "object" || entry.disabled === true) {
        delete merged[name];
        continue;
      }
      merged[name] = { ...entry, _source: "config.json" };
    }
  }

  const result = {};
  for (const [name, entry] of Object.entries(merged)) {
    const lower = name.toLowerCase();
    if (excludeSet.has(lower)) continue;
    if (isSelfRelayServer(name, entry, selfHost, selfPort)) continue;
    if (includeSet && !includeSet.has(lower)) continue;
    result[name] = entry;
  }

  return result;
}

class StdioMcpConnection {
  constructor(name, config, options = {}) {
    this.name = name;
    this.config = config;
    this.requestTimeoutMs = options.requestTimeoutMs || 60000;
    this.blockedEnvVars = options.blockedEnvVars || [];
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.stderrTail = "";
    this.tools = [];
    this.instructions = "";
    this.readyPromise = null;
  }

  async ensureConnected() {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = this.#connect();
    try {
      await this.readyPromise;
    } catch (err) {
      this.readyPromise = null;
      this.close();
      throw err;
    }
  }

  #failPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    this.proc = null;
    this.readyPromise = null;
  }

  async #connect() {
    const command = this.config.command;
    const args = Array.isArray(this.config.args) ? this.config.args.map(String) : [];
    const env = buildSafeChildEnv(this.config.env, this.blockedEnvVars);
    const cwd = this.config.cwd ? expandHome(this.config.cwd) : undefined;

    this.proc = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.buffer = Buffer.alloc(0);
    this.stderrTail = "";

    // Prevent EPIPE on broken/missing child stdin from throwing an unhandled stream error.
    this.proc.stdin.on("error", (err) => {
      this.#failPending(new Error(`MCP server "${this.name}" stdin error: ${err.message}`));
    });

    this.proc.stdout.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      this.#drainStdout();
    });

    this.proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    this.proc.on("exit", (code, signal) => {
      const reason = new Error(
        `MCP server "${this.name}" exited (code=${code}, signal=${signal})${
          this.stderrTail ? `: ${this.stderrTail.trim()}` : ""
        }`
      );
      this.#failPending(reason);
    });

    this.proc.on("error", (err) => {
      this.#failPending(err);
    });

    const initRes = await this.#request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO
    });

    this.instructions = typeof initRes?.instructions === "string" ? initRes.instructions.trim() : "";
    this.#notify("notifications/initialized", {});

    const allTools = [];
    const seenCursors = new Set();
    let cursor = undefined;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const listRes = await this.#request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(listRes?.tools)) {
        allTools.push(...listRes.tools);
      }
      const next = typeof listRes?.nextCursor === "string" ? listRes.nextCursor.trim() : "";
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    this.tools = allTools;
  }

  #drainStdout() {
    while (this.buffer.length > 0) {
      const prefix = this.buffer.subarray(0, Math.min(this.buffer.length, 32)).toString("ascii");
      if (/^Content-Length:/i.test(prefix)) {
        const sep = this.buffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const header = this.buffer.subarray(0, sep).toString("ascii");
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          this.buffer = this.buffer.subarray(sep + 4);
          continue;
        }
        const len = Number.parseInt(match[1], 10);
        const total = sep + 4 + len;
        if (this.buffer.length < total) return;
        const raw = this.buffer.subarray(sep + 4, total).toString("utf8");
        this.buffer = this.buffer.subarray(total);
        this.#handleMessage(raw);
        continue;
      }

      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.buffer.subarray(0, nl).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (!line) continue;
      this.#handleMessage(line);
    }
  }

  #handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(`MCP "${this.name}" error ${msg.error.code}: ${msg.error.message}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  #notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // Errors handled via stdin error event.
    }
  }

  #request(method, params) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.name}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.name}" request "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async callTool(toolName, args = {}) {
    await this.ensureConnected();
    return this.#request("tools/call", {
      name: toolName,
      arguments: args
    });
  }

  close() {
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // Ignore already dead process.
      }
      this.proc = null;
    }
    this.#failPending(new Error(`MCP server "${this.name}" closed`));
  }
}

class HttpMcpConnection {
  constructor(name, config, options = {}) {
    this.name = name;
    const rawUrl = config.url || config.serverUrl;
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`HTTP MCP server "${name}" URL must use http or https`);
    }
    this.url = rawUrl;
    this.headers =
      config.headers && typeof config.headers === "object" ? { ...config.headers } : {};
    this.requestTimeoutMs = options.requestTimeoutMs || 60000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.nextId = 1;
    this.sessionId = null;
    this.tools = [];
    this.instructions = "";
    this.readyPromise = null;
  }

  async ensureConnected() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.#connect();
    try {
      await this.readyPromise;
    } catch (err) {
      this.readyPromise = null;
      throw err;
    }
  }

  async #readMatchingSseReply(res, expectedId) {
    if (!res.body) {
      throw new Error(`HTTP MCP "${this.name}" SSE response had empty body`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let pending = "";

    const inspectBlock = (block) => {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) return null;
      try {
        const parsed = JSON.parse(dataLines.join("\n"));
        if (parsed && parsed.id === expectedId) return parsed;
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
      return null;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const blocks = pending.split(/\r?\n\r?\n/);
        pending = blocks.pop() ?? "";
        for (const block of blocks) {
          const match = inspectBlock(block);
          if (match) {
            await reader.cancel().catch(() => {});
            if (match.error) {
              throw new Error(
                `MCP "${this.name}" error ${match.error.code}: ${match.error.message}`
              );
            }
            return match.result;
          }
        }
      }

      pending += decoder.decode();
      if (pending.trim()) {
        const match = inspectBlock(pending);
        if (match) {
          if (match.error) {
            throw new Error(
              `MCP "${this.name}" error ${match.error.code}: ${match.error.message}`
            );
          }
          return match.result;
        }
      }
      throw new Error(`HTTP MCP "${this.name}" SSE response missing id=${expectedId}`);
    } finally {
      reader.releaseLock();
    }
  }

  async #postRpc(payload, expectReply = true) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.headers
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }

    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const text = await res.text();
      if (this.sessionId && (res.status === 404 || res.status === 401 || res.status === 410)) {
        // MCP Streamable HTTP session expired or rejected; clear cached state so next call reinitializes.
        this.sessionId = null;
        this.readyPromise = null;
      }
      throw new Error(`HTTP MCP "${this.name}" returned ${res.status}: ${text.slice(0, 300)}`);
    }

    if (!expectReply || res.status === 202 || res.status === 204) {
      if (res.body) {
        await res.body.cancel().catch(() => {});
      }
      return null;
    }

    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/event-stream")) {
      return this.#readMatchingSseReply(res, payload.id);
    }

    const text = await res.text();
    const parsed = JSON.parse(text);
    if (parsed.error) {
      throw new Error(`MCP "${this.name}" error ${parsed.error.code}: ${parsed.error.message}`);
    }
    return parsed.result;
  }

  async #connect() {
    const initRes = await this.#postRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO
      }
    });
    this.instructions = typeof initRes?.instructions === "string" ? initRes.instructions.trim() : "";

    await this.#postRpc(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      false
    );

    const allTools = [];
    const seenCursors = new Set();
    let cursor = undefined;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const listRes = await this.#postRpc({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/list",
        params: cursor ? { cursor } : {}
      });
      if (Array.isArray(listRes?.tools)) {
        allTools.push(...listRes.tools);
      }
      const next = typeof listRes?.nextCursor === "string" ? listRes.nextCursor.trim() : "";
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    this.tools = allTools;
  }

  async callTool(toolName, args = {}) {
    await this.ensureConnected();
    return this.#postRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/call",
      params: { name: toolName, arguments: args }
    });
  }

  close() {
    this.sessionId = null;
    this.readyPromise = null;
  }
}

function sanitizeToolIdentifier(serverName, toolName, usedNames) {
  const cleanServer = String(serverName).replace(/[^a-zA-Z0-9_-]/g, "_");
  const cleanTool = String(toolName).replace(/[^a-zA-Z0-9_-]/g, "_");
  let base = `${cleanServer}__${cleanTool}`.slice(0, 64);
  if (!/^[a-zA-Z0-9_-]+$/.test(base)) {
    base = `mcp_tool`;
  }
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    const tag = `_${suffix++}`;
    candidate = `${base.slice(0, 64 - tag.length)}${tag}`;
  }
  usedNames.add(candidate);
  return candidate;
}

function normalizeJsonSchema(schema) {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const copy = { ...schema };
  if (!copy.type) copy.type = "object";
  if (copy.type === "object" && (!copy.properties || typeof copy.properties !== "object")) {
    copy.properties = {};
  }
  return copy;
}

export function formatMcpToolResult(result, maxChars = 60000) {
  let text = "";
  if (result && Array.isArray(result.content)) {
    const parts = [];
    for (const item of result.content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (item.type === "resource" && item.resource?.text) {
        parts.push(item.resource.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    text = parts.join("\n\n");
  } else if (typeof result === "string") {
    text = result;
  } else {
    text = JSON.stringify(result ?? {});
  }

  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n[...MCP tool output truncated at ${maxChars} chars...]`;
  }
  return text;
}

export class McpBridgeManager {
  constructor(mcpBridgeConfig = {}, options = {}) {
    this.config = mcpBridgeConfig;
    this.options = options;
    this.serverConfigs = {};
    this.connections = new Map();
    this.reload(mcpBridgeConfig, options);
  }

  reload(nextConfig = {}, nextOptions = this.options) {
    this.closeAll();
    this.config = nextConfig;
    this.options = nextOptions;
    this.serverConfigs =
      nextConfig && nextConfig.enabled !== false
        ? discoverMcpServerConfigs(nextConfig, nextOptions)
        : {};
  }

  getConfiguredServerNames() {
    return Object.keys(this.serverConfigs);
  }

  #getOrCreateConnection(name) {
    let conn = this.connections.get(name);
    if (conn) return conn;
    const cfg = this.serverConfigs[name];
    if (!cfg) {
      throw new Error(`Unknown MCP server "${name}"`);
    }
    const opts = {
      requestTimeoutMs: this.config.toolTimeoutMs || 60000,
      blockedEnvVars: this.options.blockedEnvVars || [],
      fetchImpl: this.options.fetchImpl
    };
    if (cfg.url || cfg.serverUrl) {
      conn = new HttpMcpConnection(name, cfg, opts);
    } else if (cfg.command) {
      conn = new StdioMcpConnection(name, cfg, opts);
    } else {
      throw new Error(`MCP server "${name}" must specify "command" or "url"`);
    }
    this.connections.set(name, conn);
    return conn;
  }

  async listTools({ serverFilter = null } = {}) {
    const names = this.getConfiguredServerNames().filter((name) => {
      if (!Array.isArray(serverFilter) || serverFilter.length === 0) return true;
      return serverFilter.some((f) => f.toLowerCase() === name.toLowerCase());
    });

    const usedNames = new Set();
    const openAiTools = [];
    const toolMap = new Map();
    const instructions = [];
    const errors = [];

    for (const name of names) {
      try {
        const conn = this.#getOrCreateConnection(name);
        await conn.ensureConnected();
        if (conn.instructions) {
          instructions.push(`[MCP Server: ${name}]\n${conn.instructions}`);
        }
        for (const tool of conn.tools) {
          if (!tool || typeof tool.name !== "string") continue;
          const openAiName = sanitizeToolIdentifier(name, tool.name, usedNames);
          const schema = normalizeJsonSchema(tool.inputSchema || tool.parameters);
          openAiTools.push({
            type: "function",
            function: {
              name: openAiName,
              description: tool.description || `MCP tool ${tool.name} from ${name}`,
              parameters: schema
            }
          });
          toolMap.set(openAiName, {
            serverName: name,
            toolName: tool.name,
            schema,
            connection: conn
          });
        }
      } catch (err) {
        errors.push({ server: name, error: err.message });
      }
    }

    return {
      servers: names,
      openAiTools,
      toolMap,
      instructionsText: instructions.join("\n\n"),
      errors
    };
  }

  async callMappedTool(entry, rawArgs = {}, { workspaceDir = null } = {}) {
    const args = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};
    const props = entry.schema?.properties || {};
    // Convenience for per-project MCP servers like codegraph: default projectPath to active workspace.
    if (workspaceDir && "projectPath" in props && !args.projectPath) {
      args.projectPath = workspaceDir;
    }

    const started = Date.now();
    const rawResult = await entry.connection.callTool(entry.toolName, args);
    const text = formatMcpToolResult(rawResult, this.config.maxToolResultChars || 60000);
    return {
      text,
      isError: Boolean(rawResult?.isError),
      durationMs: Date.now() - started
    };
  }

  async getStatus() {
    const configured = this.getConfiguredServerNames();
    const servers = [];
    for (const name of configured) {
      const conn = this.connections.get(name);
      servers.push({
        name,
        transport:
          this.serverConfigs[name]?.url || this.serverConfigs[name]?.serverUrl ? "http" : "stdio",
        connected: Boolean(conn && conn.readyPromise),
        toolCount: conn ? conn.tools.length : null,
        tools: conn ? conn.tools.map((t) => t.name) : []
      });
    }
    return {
      enabled: this.config?.enabled !== false,
      mode: this.config?.mode || "auto",
      configuredServers: configured,
      servers
    };
  }

  closeAll() {
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }
}
