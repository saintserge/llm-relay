import fs from "node:fs";
import path from "node:path";

import { expandHome } from "./config.mjs";
import { encodeImageFileToDataUrl, readTextAttachment } from "./images.mjs";

export const DEFAULT_RELAY_URL = "http://127.0.0.1:8787";

function normalizeImageEntry(entry, defaultDetail, allowedRoots) {
  if (typeof entry === "string") {
    if (entry.startsWith("data:image/")) {
      return {
        type: "image_url",
        image_url: { url: entry, detail: defaultDetail || "auto" }
      };
    }
    const encoded = encodeImageFileToDataUrl(entry, { allowedRoots });
    return {
      type: "image_url",
      image_url: { url: encoded.dataUrl, detail: defaultDetail || "auto" }
    };
  }

  if (entry && typeof entry === "object") {
    const detail = entry.detail || defaultDetail || "auto";
    if (typeof entry.dataUrl === "string" && entry.dataUrl.startsWith("data:image/")) {
      return {
        type: "image_url",
        image_url: { url: entry.dataUrl, detail }
      };
    }
    if (typeof entry.path === "string") {
      const encoded = encodeImageFileToDataUrl(entry.path, { allowedRoots });
      return {
        type: "image_url",
        image_url: { url: encoded.dataUrl, detail }
      };
    }
  }

  throw new Error("Each image must be a file path, data:image/... URL, or { path, detail }");
}

export function buildUserContent({
  prompt = "",
  files = [],
  images = [],
  detail = "auto",
  allowedRoots = []
}) {
  const sections = [];

  for (const filePath of files) {
    const file = readTextAttachment(filePath, { allowedRoots });
    sections.push(`--- File: ${filePath} ---\n${file.content}`);
  }

  if (prompt && prompt.trim()) {
    sections.push(prompt);
  }

  const combinedText = sections.join("\n\n");

  if (!images || images.length === 0) {
    return combinedText;
  }

  const parts = [];
  if (combinedText) {
    parts.push({ type: "text", text: combinedText });
  }
  for (const img of images) {
    parts.push(normalizeImageEntry(img, detail, allowedRoots));
  }
  return parts;
}

function buildHeaders({
  localToken = "",
  workspace = "",
  includeProjectDocs = undefined,
  mcpMode = "",
  mcpServers = [],
  effort = "",
  cacheKey = ""
} = {}) {
  const headers = {
    "content-type": "application/json"
  };
  if (localToken) {
    headers.authorization = `Bearer ${localToken}`;
  }
  if (workspace && String(workspace).trim()) {
    const ws = String(workspace).trim();
    // Encode non-ASCII workspace paths (e.g. Cyrillic) in ASCII-safe base64url so fetch headers never throw.
    if (/^[\x20-\x7e]+$/.test(ws)) {
      headers["x-relay-workspace"] = ws;
    } else {
      headers["x-relay-workspace-b64"] = Buffer.from(ws, "utf8").toString("base64url");
    }
  }
  if (typeof includeProjectDocs === "boolean") {
    headers["x-relay-project-docs"] = includeProjectDocs ? "1" : "0";
  }
  if (mcpMode && String(mcpMode).trim()) {
    headers["x-relay-mcp"] = String(mcpMode).trim();
  }
  if (Array.isArray(mcpServers) && mcpServers.length > 0) {
    headers["x-relay-mcp-servers"] = mcpServers.join(",");
  }
  if (effort && String(effort).trim()) {
    headers["x-relay-effort"] = String(effort).trim();
  }
  if (cacheKey && String(cacheKey).trim()) {
    headers["x-relay-cache-key"] = String(cacheKey).trim();
  }
  return headers;
}

async function fetchRelay(fetchImpl, url, init, baseUrl) {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    const code = err?.cause?.code || err?.code || "";
    const detail = code || err?.cause?.message || err?.message || "network error";
    const hint =
      code === "ECONNREFUSED"
        ? ' Is the daemon running? Try "make status" or "make install".'
        : "";
    throw new Error(`Cannot reach llm-relay at ${baseUrl} (${detail}).${hint}`);
  }
}

export async function getRelayHealth({
  relayUrl = process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL,
  timeoutMs = 10000,
  fetchImpl = globalThis.fetch
} = {}) {
  const base = relayUrl.replace(/\/+$/, "");
  const res = await fetchRelay(
    fetchImpl,
    `${base}/healthz`,
    {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs)
    },
    base
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Relay health check failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

export async function listRelayModels({
  relayUrl = process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL,
  localToken = process.env.LLM_RELAY_LOCAL_TOKEN || "",
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch
} = {}) {
  const base = relayUrl.replace(/\/+$/, "");
  const res = await fetchRelay(
    fetchImpl,
    `${base}/v1/models`,
    {
      method: "GET",
      headers: localToken ? { authorization: `Bearer ${localToken}` } : {},
      signal: AbortSignal.timeout(timeoutMs)
    },
    base
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Relay /v1/models failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

export async function getRelayTools({
  relayUrl = process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL,
  localToken = process.env.LLM_RELAY_LOCAL_TOKEN || "",
  connect = false,
  timeoutMs = 30000,
  fetchImpl = globalThis.fetch
} = {}) {
  const base = relayUrl.replace(/\/+$/, "");
  const query = connect ? "?connect=1" : "";
  const res = await fetchRelay(
    fetchImpl,
    `${base}/v1/relay/tools${query}`,
    {
      method: "GET",
      headers: localToken ? { authorization: `Bearer ${localToken}` } : {},
      signal: AbortSignal.timeout(timeoutMs)
    },
    base
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Relay /v1/relay/tools failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

function extractMessageRefusal(message) {
  if (!message) return "";
  if (typeof message.refusal === "string" && message.refusal.length > 0) {
    return message.refusal;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && typeof part.refusal === "string")
      .map((part) => part.refusal)
      .join("");
  }
  return "";
}

export async function sendChatCompletion({
  relayUrl = process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL,
  localToken = process.env.LLM_RELAY_LOCAL_TOKEN || "",
  model = "default",
  system = "",
  messages = null,
  prompt = "",
  files = [],
  images = [],
  detail = "auto",
  temperature = undefined,
  maxTokens = undefined,
  effort = "",
  cacheKey = "",
  stream = false,
  workspace = "",
  includeProjectDocs = undefined,
  mcpMode = "",
  mcpServers = [],
  timeoutMs = 300000,
  allowedRoots = [],
  onDelta = null,
  onRefusalDelta = null,
  fetchImpl = globalThis.fetch
}) {
  const outboundMessages = [];

  if (system && system.trim()) {
    outboundMessages.push({ role: "system", content: system.trim() });
  }

  if (Array.isArray(messages) && messages.length > 0) {
    for (const msg of messages) {
      outboundMessages.push({ ...msg });
    }
  }

  const hasPromptOrAttachments =
    (typeof prompt === "string" && prompt.trim().length > 0) ||
    (Array.isArray(files) && files.length > 0) ||
    (Array.isArray(images) && images.length > 0);

  if (hasPromptOrAttachments) {
    const content = buildUserContent({ prompt, files, images, detail, allowedRoots });
    outboundMessages.push({ role: "user", content });
  }

  if (outboundMessages.length === 0) {
    throw new Error("Provide a prompt, messages, files, or images");
  }

  const payload = {
    model,
    messages: outboundMessages,
    stream: Boolean(stream)
  };
  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    payload.temperature = temperature;
  }
  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    payload.max_tokens = maxTokens;
  }

  const base = relayUrl.replace(/\/+$/, "");
  const res = await fetchRelay(
    fetchImpl,
    `${base}/v1/chat/completions`,
    {
      method: "POST",
      headers: buildHeaders({
        localToken,
        workspace,
        includeProjectDocs,
        mcpMode,
        mcpServers,
        effort,
        cacheKey
      }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    },
    base
  );

  if (!res.ok) {
    const errBody = await res.text();
    let msg = errBody;
    try {
      const parsed = JSON.parse(errBody);
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {
      // Keep raw body.
    }
    throw new Error(`Relay request failed (HTTP ${res.status}): ${msg}`);
  }

  if (stream && (res.headers.get("content-type") || "").includes("text/event-stream") && res.body) {
    const decoder = new TextDecoder("utf-8");
    let pending = "";
    let fullText = "";
    let fullRefusal = "";
    let fullReasoning = "";
    let responseModel = model;
    let usage = null;
    let sawTerminal = false;

    const processBlock = (block) => {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      const dataStr = dataLines.join("\n").trim();
      if (!dataStr) return;
      if (dataStr === "[DONE]") {
        sawTerminal = true;
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (parsed.error) {
        const errMsg =
          typeof parsed.error === "string"
            ? parsed.error
            : parsed.error.message || JSON.stringify(parsed.error);
        throw new Error(`Relay stream error: ${errMsg}`);
      }
      if (parsed.model) responseModel = parsed.model;
      if (parsed.usage) usage = parsed.usage;
      const choice = parsed.choices?.[0];
      if (choice?.finish_reason != null) {
        sawTerminal = true;
      }
      const delta = choice?.delta;
      if (delta) {
        if (typeof delta.content === "string" && delta.content.length > 0) {
          fullText += delta.content;
          if (onDelta) onDelta(delta.content);
        }
        if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
          fullRefusal += delta.refusal;
          if (onRefusalDelta) onRefusalDelta(delta.refusal);
        }
        if (typeof delta.reasoning_content === "string") {
          fullReasoning += delta.reasoning_content;
        } else if (typeof delta.reasoning === "string") {
          fullReasoning += delta.reasoning;
        }
      }
    };

    for await (const chunk of res.body) {
      pending += decoder.decode(chunk, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop() ?? "";
      for (const block of blocks) {
        processBlock(block);
      }
    }

    pending += decoder.decode();
    if (pending.trim()) {
      processBlock(pending);
    }

    if (!sawTerminal) {
      throw new Error("Relay stream ended prematurely before completion");
    }

    return {
      text: fullText,
      refusal: fullRefusal,
      reasoning: fullReasoning,
      model: responseModel,
      usage,
      raw: null
    };
  }

  const data = await res.json();
  if (data?.error) {
    const errMsg =
      typeof data.error === "string"
        ? data.error
        : data.error.message || JSON.stringify(data.error);
    throw new Error(`Relay returned error: ${errMsg}`);
  }
  const choice = data.choices?.[0];
  const text = extractMessageText(choice?.message);
  const refusal = extractMessageRefusal(choice?.message);
  const reasoning = choice?.message?.reasoning_content || choice?.message?.reasoning || "";

  return {
    text,
    refusal,
    reasoning,
    model: data.model || model,
    usage: data.usage || null,
    raw: data
  };
}

function detectWorkspaceWithDocs(startDir) {
  const resolvedStart = path.resolve(startDir);
  let current = resolvedStart;
  for (let depth = 0; depth < 10; depth++) {
    if (
      fs.existsSync(path.join(current, "AGENTS.md")) ||
      fs.existsSync(path.join(current, "CLAUDE.md")) ||
      fs.existsSync(path.join(current, "GEMINI.md")) ||
      fs.existsSync(path.join(current, ".claude", "CLAUDE.md")) ||
      fs.existsSync(path.join(current, ".codegraph"))
    ) {
      return resolvedStart;
    }
    if (fs.existsSync(path.join(current, ".git"))) {
      return "";
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return "";
}

export function parseAskArgs(argv) {
  const opts = {
    model: "default",
    system: "",
    images: [],
    files: [],
    detail: "auto",
    stream: false,
    json: false,
    temperature: undefined,
    maxTokens: undefined,
    effort: "",
    cacheKey: "",
    workspace: "",
    includeProjectDocs: undefined,
    mcpMode: "",
    mcpServers: [],
    relayUrl: process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL,
    timeoutMs: 300000,
    help: false,
    promptParts: []
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-m":
      case "--model":
        opts.model = next();
        break;
      case "-e":
      case "--effort":
        opts.effort = next();
        break;
      case "--cache-key":
        opts.cacheKey = next();
        break;
      case "--no-cache":
        opts.cacheKey = "off";
        break;
      case "-s":
      case "--system":
        opts.system = next();
        break;
      case "-i":
      case "--image":
        opts.images.push(next());
        break;
      case "-f":
      case "--file":
        opts.files.push(next());
        break;
      case "-w":
      case "--workspace":
        opts.workspace = next();
        break;
      case "--no-project-docs":
        opts.includeProjectDocs = false;
        break;
      case "--mcp":
        opts.mcpMode = next();
        break;
      case "--no-mcp":
        opts.mcpMode = "off";
        break;
      case "--mcp-server":
        opts.mcpServers.push(next());
        break;
      case "--detail":
        opts.detail = next();
        break;
      case "--stream":
        opts.stream = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--temperature":
        opts.temperature = Number(next());
        break;
      case "--max-tokens":
        opts.maxTokens = Number.parseInt(next(), 10);
        break;
      case "--url":
        opts.relayUrl = next();
        break;
      case "--timeout":
        opts.timeoutMs = Number.parseInt(next(), 10);
        break;
      case "--":
        opts.promptParts.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        opts.promptParts.push(arg);
        break;
    }
  }

  return opts;
}

export const ASK_HELP_TEXT = `Usage: llm-relay ask [options] [prompt...]

Send text, code files, and images through the local OpenAI-compatible relay.

Options:
  -m, --model <alias>     Model alias or name (default: "default")
  -e, --effort <level>    Reasoning effort: auto | off | none | minimal | low | medium | high | xhigh | max
      --cache-key <key>   Prompt cache key override for upstream KV caching (or "off")
      --no-cache          Shortcut for --cache-key off
  -s, --system <text>     Optional caller system prompt (combined with relay prompt)
  -w, --workspace <dir>   Workspace directory for AGENTS.md/CLAUDE.md and MCP projectPath
      --no-project-docs   Disable AGENTS.md / CLAUDE.md loading for this request
      --mcp <mode>        MCP bridge mode: auto | on | off
      --no-mcp            Shortcut for --mcp off
      --mcp-server <name> Limit MCP bridge to specific server(s) (repeatable, e.g. codegraph)
  -i, --image <path>      Attach a local PNG/JPEG/GIF/WebP image (repeatable)
      --detail <level>    Image detail: auto | low | high (default: auto)
  -f, --file <path>       Attach a UTF-8 text/code file (repeatable)
      --stream            Stream SSE deltas to stdout
      --json              Print raw JSON response (non-streaming)
      --temperature <n>   Sampling temperature
      --max-tokens <n>    Max output tokens
      --url <url>         Relay base URL (default: $LLM_RELAY_URL or http://127.0.0.1:8787)
      --timeout <ms>      Request timeout in ms (default: 300000)
  -h, --help              Show this help
`;

async function readStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runAskCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const isTTY = io.isTTY ?? Boolean(stdin.isTTY);
  const cwd = io.cwd || process.cwd();

  const opts = parseAskArgs(argv);
  if (opts.help) {
    stdout.write(ASK_HELP_TEXT);
    return 0;
  }

  let prompt = opts.promptParts.join(" ").trim();
  if (!prompt && !isTTY) {
    prompt = (await readStdin(stdin)).trim();
  }

  if (!prompt && opts.files.length === 0 && opts.images.length === 0) {
    stderr.write("Error: provide a prompt, stdin input, --file, or --image\n");
    return 1;
  }

  let workspace = "";
  if (opts.workspace && opts.workspace.trim()) {
    const expanded = expandHome(opts.workspace.trim());
    workspace = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(cwd, expanded);
  } else if (opts.includeProjectDocs !== false) {
    workspace = detectWorkspaceWithDocs(cwd);
  }

  let streamedOutput = "";
  const result = await sendChatCompletion({
    relayUrl: opts.relayUrl,
    model: opts.model,
    system: opts.system,
    prompt,
    files: opts.files,
    images: opts.images,
    detail: opts.detail,
    temperature: opts.temperature,
    maxTokens: opts.maxTokens,
    effort: opts.effort,
    cacheKey: opts.cacheKey,
    workspace,
    includeProjectDocs: opts.includeProjectDocs,
    mcpMode: opts.mcpMode,
    mcpServers: opts.mcpServers,
    stream: opts.stream && !opts.json,
    timeoutMs: opts.timeoutMs,
    fetchImpl: io.fetchImpl,
    onDelta:
      opts.stream && !opts.json
        ? (delta) => {
            streamedOutput += delta;
            stdout.write(delta);
          }
        : null,
    onRefusalDelta:
      opts.stream && !opts.json
        ? (delta) => {
            streamedOutput += delta;
            stdout.write(delta);
          }
        : null
  });

  const displayText = result.text || result.refusal || "";
  if (opts.json) {
    stdout.write(`${JSON.stringify(result.raw ?? result, null, 2)}\n`);
  } else if (opts.stream && streamedOutput.length > 0) {
    if (!streamedOutput.endsWith("\n")) {
      stdout.write("\n");
    }
  } else {
    stdout.write(`${displayText}${displayText.endsWith("\n") ? "" : "\n"}`);
  }

  return 0;
}
