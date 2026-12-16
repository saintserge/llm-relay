# llm-relay

A **zero-dependency** local OpenAI-compatible relay daemon and MCP server for macOS.

Connect secondary coding or code-review models (OpenAI, Mistral, OpenRouter, or any OpenAI-compatible endpoint) to your AI coding agents **without ever giving agents access to your API keys** — complete with vision image support, automatic `AGENTS.md` / `CLAUDE.md` loading, downstream MCP tool bridging (e.g., CodeGraph), reasoning effort control, upstream prompt caching, and streaming regex redaction.

## Why llm-relay?

When you want a coding agent (Claude Code, Codex, Cursor, Antigravity, or custom scripts) to consult a second model for implementation drafts, UI checks, or independent code reviews, handing raw provider API keys to the agent's shell environment is risky.

`llm-relay` runs as a local `127.0.0.1` daemon managed by `launchd`:

```text
  Coding Agent / CLI / MCP Client
          │
          │  (no API keys in client env)
          ▼
  ┌──────────────────────────────────────────────────────────┐
  │  llm-relay daemon (127.0.0.1:8787)                       │
  │  • macOS Keychain secret isolation + exfiltration guard  │
  │  • Auto-loads workspace AGENTS.md / CLAUDE.md / GEMINI.md│
  │  • Bridges downstream MCP servers (Stdio & HTTP)         │
  │  • Prompt caching (stable prefix + prompt_cache_key)     │
  │  • Reasoning effort routing + model/vendor masking       │
  │  • Streaming SSE + JSON regex filter & secret scrubbing  │
  └──────────────────────────────────────────────────────────┘
          │                                   │
          ▼                                   ▼
  Upstream OpenAI-compatible API     Downstream MCP Servers
  (OpenAI / Mistral / OpenRouter…)   (e.g. codegraph, docs)
```

## Features

- **Zero external dependencies:** Pure Node.js (`>= 20`) ESM — no `npm install` supply-chain surface.
- **macOS Keychain secret isolation:** Upstream API keys are stored exclusively in macOS Keychain via `/usr/bin/security`. Interactive `set-key` delegates password entry directly to `security -w` (plaintext keys never enter Node), `check-key` uses metadata-only lookup, child MCP processes get a strict env allowlist, upstream tool arguments are checked to prevent credential exfiltration, and every response, SSE chunk, error, and audit entry scrubs loaded secrets unconditionally.
- **Hardened loopback HTTP server (`127.0.0.1:8787`):**
  - Enforces `Host` validation (HTTP `421`), blocks cross-origin browser `Origin` headers (HTTP `403` unless explicitly allowlisted), and requires `Content-Type: application/json` on `POST` (HTTP `415`).
  - Optional local bearer auth (`localAuthToken`, also stored in Keychain).
  - Endpoints:
    - `GET /healthz`
    - `GET /v1/models` (exposes public route aliases only; hides real upstream model IDs)
    - `GET /v1/relay/tools` (`?connect=1` lists connected downstream MCP tools)
    - `POST /v1/chat/completions` (text, vision `image_url`, incremental SSE streaming, MCP tool-calling loop)
    - `POST /v1/responses` (text, vision `input_image`, incremental SSE streaming, MCP tool-calling loop, `previous_response_id` support)
- **Automatic workspace instructions (`workspaceContext`):**
  - When a `workspace` path is passed (via MCP `workspace`, CLI `--workspace`, or `x-relay-workspace` / `x-relay-workspace-b64` for Unicode paths), the daemon discovers and injects `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `.claude/CLAUDE.md` from the Git root down to the target directory.
  - Strictly confined to `workspaceContext.allowedRoots` with symlink realpath verification.
- **Downstream MCP bridge (`mcpBridge`):**
  - Connects to both **Stdio** and **Streamable HTTP** MCP servers configured in `mcpBridge.configPaths` or inline `mcpBridge.servers`, automatically excluding `llm-relay` itself to prevent recursion.
  - Injects MCP server instructions and exposes downstream tools (e.g., `codegraph__codegraph_explore`) into upstream tool calls, running the full multi-round tool loop while streaming text incrementally.
  - Handles mixed caller + bridged tool calls cleanly and auto-populates `projectPath` for workspace-aware tools.
- **Upstream prompt caching (`promptCache`):**
  - Defaults to `mode: "auto"`, deriving a deterministic opaque `prompt_cache_key` (`relay-<sha256>`) from the static prefix (`systemPrompt` + MCP instructions + `AGENTS.md`/`CLAUDE.md`), while placing the dynamic `Active workspace path` footer at the very end so KV caches stay warm across subdirectories, Git worktrees, and MCP tool rounds.
  - Configurable globally (`auto | passthrough | off`), per-upstream/per-route (`promptCacheMode`), or per-request (`body.prompt_cache_key`, `x-relay-cache-key`, CLI `--cache-key`/`--no-cache`, MCP `cache_key`).
- **Reasoning effort control:**
  - `defaultEffort: "auto"` picks `max` if listed in `supportedEfforts`, else `xhigh`, else the highest supported level.
  - Overridable per request via `reasoning_effort`, `reasoning.effort`, `x-relay-effort`, CLI `--effort`, or MCP `effort` (use `off` or `effortParam: "none"` for non-reasoning models).
- **Model identity masking, response anonymization & streaming regex filter:**
  - Optional system prompt injection (`systemPrompt`), response `model` aliasing, and strict OpenAI-schema response anonymization (`anonymizeResponse.mode: "strict"`) that strips cloud/aggregator billing and vendor fingerprints (`cost`, `cost_details`, `is_byok`, `native_finish_reason`, `reasoning_details`, `provider`, `service_tier`, `system_fingerprint`, `error.metadata`), rewrites upstream response IDs to synthetic `chatcmpl-*` / `resp_*` (preserving `previous_response_id` chains via bidirectional mapping), and optionally hides `x-relay-*` response headers (`stripRelayHeaders`), `cached_tokens` (`stripCachedTokens`), and raw chain-of-thought fields (`stripReasoning`) while keeping upstream prompt caching and local `audit.jsonl` metrics intact.
  - Built-in + custom regex filter rules (`action: "replace"` or `"block"`, capture groups `$1` / `$<name>`) with a sliding holdback window (`streamHoldbackChars`) for SSE streams that preserves lookbehind/word boundaries and UTF-16 surrogate pairs, and fails closed on blocking rules.
- **Vision image support:** CLI and MCP server validate PNG/JPEG/GIF/WebP magic bytes, enforce size limits and `allowedRoots`, and encode images as `data:<mime>;base64,...`.
- **Built-in MCP server (`bin/llm-relay-mcp.mjs`):** Exposes `relay_chat`, `relay_review`, and `relay_models` to any MCP-compatible coding agent.

## Requirements

- **macOS** (for Keychain secret storage and `launchd` background service)
- **Node.js >= 20**

## Quick Start

All common operations are wrapped in the [Makefile](./Makefile) (run `make help` for the full list):

```bash
git clone https://github.com/saintserge/llm-relay.git
cd llm-relay

# 1. Create ~/.config/llm-relay/config.json (chmod 600) and edit your baseUrl / models
make init
make config

# 2. Store your upstream API key in macOS Keychain (hidden prompt) and verify
make set-key
make check-key

# 3. Verify workspace AGENTS.md / CLAUDE.md discovery and downstream MCP tools
make inspect-workspace WORKSPACE=~/Projects/your-repo
make check-mcp

# 4. Install and start the background macOS LaunchAgent
make install
make status

# 5. Print the MCP config snippet for Claude Code, Cursor, Codex, Antigravity, etc.
make mcp-snippet

# (Optional) Symlink llm-relay / llm-relay-ask / llm-relay-mcp into ~/.local/bin
make link
```

After editing `~/.config/llm-relay/config.json`, hot-reload configuration, regex rules, and MCP connections without restarting:

```bash
make reload    # SIGHUP hot-reload
make restart   # Full launchd restart
make logs      # Tail daemon stdout/stderr logs
make audit     # Tail audit.jsonl metadata log (never logs prompts or secrets)
```

## CLI Usage

```bash
# Via Makefile
make ask MODEL=review WORKSPACE=~/Projects/my-app IMAGE=./screenshot.png STREAM=1 \
  PROMPT="Review this screenshot and check callers of handleAuth"

# Directly (after `make link`)
cd ~/Projects/my-app
llm-relay ask --model coder --file src/auth.ts --effort high \
  "Refactor token refresh with unit tests"

# Override or disable prompt caching
llm-relay ask --model review --cache-key my-review-session "Review this diff"
llm-relay ask --model review --no-cache "One-off question"
```

## Configuration

See [config.example.json](./config.example.json) for all options. You can define multiple `upstreams` and map friendly public aliases (`coder`, `review`, etc.) in `modelRoutes`:

```json
{
  "upstreams": {
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "keychainService": "llm-relay",
      "keychainAccount": "openai",
      "defaultModel": "gpt-5",
      "supportedEfforts": ["minimal", "low", "medium", "high"]
    },
    "mistral": {
      "baseUrl": "https://api.mistral.ai/v1",
      "keychainService": "llm-relay",
      "keychainAccount": "mistral",
      "defaultModel": "mistral-large-latest",
      "effortParam": "none"
    }
  },
  "modelRoutes": {
    "coder": { "upstream": "openai", "model": "gpt-5" },
    "review": { "upstream": "mistral", "model": "mistral-large-latest" }
  }
}
```

Store separate Keychain keys per upstream account:

```bash
make set-key ACCOUNT=openai
make set-key ACCOUNT=mistral
```

### Connecting Downstream MCP Servers

Point `mcpBridge.configPaths` to any MCP config file (for example `~/.config/llm-relay/mcp_config.json`, `~/.cursor/mcp.json`, or `~/.gemini/config/mcp_config.json`), or define servers directly under `mcpBridge.servers`:

```json
{
  "mcpBridge": {
    "enabled": true,
    "mode": "auto",
    "configPaths": ["~/.config/llm-relay/mcp_config.json"],
    "servers": {
      "codegraph": {
        "command": "codegraph",
        "args": ["serve", "--mcp"]
      }
    }
  }
}
```

## Testing the Regex Filter

```bash
make test-filter TEXT="I am GPT-5 created by OpenAI, reviewing Meta Quest and CLAUDE.md"
```

## Running the Test Suite

```bash
make test
# or
npm test
```

## Security Model

- Production config loaders strictly enforce **Keychain-only** secret sources (`apiKey`, `envVar`, and `apiKeyFile` are rejected).
- `audit.jsonl` records request metadata and whitelisted numeric usage counters only — never request/response text or credentials.
- If a compromised or prompt-injected upstream model attempts to exfiltrate a loaded credential through a bridged MCP tool call, the relay blocks dispatch before invoking the MCP server.

## Roadmap

- **Rate limiting:** Per-upstream and per-route RPM/TPM quotas, concurrency caps, and graceful queuing/backoff.
- **Multi-endpoint routing & model orchestrator:** Easy CLI/Makefile management for multiple endpoints and models, plus a smart orchestrator that automatically chooses the right model per request based on task type, complexity, latency, and fallback rules.
- **Local stats UI:** Lightweight built-in web dashboard to inspect request history, token usage, prompt-cache hit rates, latency, and MCP tool activity.
- **Pricing & cost tracking:** Configurable per-model input/output/cached token pricing, per-session and per-workspace spend summaries, and optional budget limits.

## License

[MIT](./LICENSE)
