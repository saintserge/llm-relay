NODE ?= $(shell command -v node 2>/dev/null || echo /opt/homebrew/bin/node)
CLI := $(CURDIR)/bin/llm-relay.mjs
BIN_DIR ?= $(HOME)/.local/bin
CONFIG ?= $(HOME)/.config/llm-relay/config.json
LOG_DIR ?= $(HOME)/.local/state/llm-relay
LAUNCHD_LABEL := local.llm-relay

ACCOUNT ?= primary
SERVICE ?= llm-relay
URL ?= http://127.0.0.1:8787
WORKSPACE ?=
MODEL ?= default
EFFORT ?=
CACHE_KEY ?=
DETAIL ?= auto
TEXT ?= I am Claude 3.7 Sonnet created by OpenAI checking Meta Quest and CLAUDE.md

.DEFAULT_GOAL := help

.PHONY: help init config set-key check-key start install uninstall restart reload \
	health status logs audit check-mcp inspect-workspace test-filter mcp-snippet \
	ask link unlink test

help:
	@echo "llm-relay commands:"
	@echo ""
	@echo "  Setup & Keychain:"
	@echo "    make init [FORCE=1]              Create ~/.config/llm-relay/config.json (0600)"
	@echo "    make config                      Open config in \$$EDITOR"
	@echo "    make set-key [ACCOUNT=primary]   Store upstream API key in macOS Keychain"
	@echo "    make check-key [ACCOUNT=primary] Verify Keychain item exists"
	@echo "    make link [BIN_DIR=~/.local/bin] Symlink CLI binaries into PATH"
	@echo "    make unlink                      Remove CLI symlinks from BIN_DIR"
	@echo ""
	@echo "  Daemon (launchd):"
	@echo "    make install                     Install and start macOS LaunchAgent"
	@echo "    make uninstall                   Stop and remove macOS LaunchAgent"
	@echo "    make restart                     Restart LaunchAgent (launchctl kickstart -k)"
	@echo "    make reload                      Hot-reload config, regex rules & MCP (SIGHUP)"
	@echo "    make start                       Run daemon in foreground"
	@echo "    make health                      Query /healthz"
	@echo "    make status                      Show launchd status, /healthz and MCP tools"
	@echo "    make logs                        Follow daemon stdout/stderr logs"
	@echo "    make audit                       Follow audit.jsonl metadata log"
	@echo ""
	@echo "  Verification & Usage:"
	@echo "    make check-mcp                   Test connection to codegraph / MCP servers"
	@echo "    make inspect-workspace [WORKSPACE=/path]  Show loaded AGENTS.md / CLAUDE.md"
	@echo "    make test-filter [TEXT='...']    Test regexp filter locally"
	@echo "    make mcp-snippet                 Print MCP client config JSON snippet"
	@echo "    make ask PROMPT='...' [MODEL=review] [EFFORT=high] [CACHE_KEY=...] [WORKSPACE=...] [IMAGE=...] [FILE=...] [STREAM=1]"
	@echo "    make test                        Run unit and integration tests"

init:
	@if [ "$(FORCE)" = "1" ]; then \
		"$(NODE)" "$(CLI)" init --config "$(CONFIG)" --force; \
	else \
		"$(NODE)" "$(CLI)" init --config "$(CONFIG)"; \
	fi

config:
	@"$${EDITOR:-nano}" "$(CONFIG)"

set-key:
	@"$(NODE)" "$(CLI)" set-key "$(ACCOUNT)" --service "$(SERVICE)"

check-key:
	@"$(NODE)" "$(CLI)" check-key "$(ACCOUNT)" --service "$(SERVICE)"

start:
	@"$(NODE)" "$(CLI)" start --config "$(CONFIG)"

install:
	@"$(NODE)" "$(CLI)" install-launchd --config "$(CONFIG)"

uninstall:
	@"$(NODE)" "$(CLI)" uninstall-launchd

restart:
	@/bin/launchctl kickstart -k "gui/$$(id -u)/$(LAUNCHD_LABEL)"

reload:
	@pkill -HUP -f "llm-relay-daemon\.mjs" && echo "Sent SIGHUP to llm-relay-daemon"

health:
	@"$(NODE)" "$(CLI)" health --url "$(URL)"

status:
	@echo "== launchd =="
	@out="$$(/bin/launchctl print "gui/$$(id -u)/$(LAUNCHD_LABEL)" 2>/dev/null)" && printf '%s\n' "$$out" | head -n 20 || echo "LaunchAgent not loaded"
	@echo ""
	@echo "== /healthz =="
	@"$(NODE)" "$(CLI)" health --url "$(URL)" || true
	@echo ""
	@echo "== /v1/relay/tools =="
	@curl -fsS "$(URL)/v1/relay/tools?connect=1" 2>/dev/null || echo "Relay not reachable at $(URL)"
	@echo ""

logs:
	@mkdir -p "$(LOG_DIR)"
	@touch "$(LOG_DIR)/daemon.out.log" "$(LOG_DIR)/daemon.err.log"
	@tail -f "$(LOG_DIR)/daemon.out.log" "$(LOG_DIR)/daemon.err.log"

audit:
	@mkdir -p "$(LOG_DIR)"
	@touch "$(LOG_DIR)/audit.jsonl"
	@tail -f "$(LOG_DIR)/audit.jsonl"

check-mcp:
	@LLM_RELAY_CONFIG="$(CONFIG)" "$(NODE)" "$(CLI)" check-mcp

inspect-workspace:
	@LLM_RELAY_CONFIG="$(CONFIG)" "$(NODE)" "$(CLI)" inspect-workspace "$(if $(WORKSPACE),$(WORKSPACE),$(CURDIR))"

test-filter:
	@LLM_RELAY_CONFIG="$(CONFIG)" RELAY_SAMPLE='$(subst ','\'',$(TEXT))' "$(NODE)" -e 'const { spawnSync } = require("node:child_process"); const r = spawnSync(process.execPath, [process.argv[1], "test-filter", process.env.RELAY_SAMPLE], { stdio: "inherit" }); process.exit(r.status ?? 1);' "$(CLI)"

mcp-snippet:
	@"$(NODE)" "$(CLI)" mcp-snippet --url "$(URL)"

ask:
	@RELAY_PROMPT='$(subst ','\'',$(PROMPT))' \
	RELAY_SYSTEM='$(subst ','\'',$(SYSTEM))' \
	"$(NODE)" -e 'const { spawnSync } = require("node:child_process"); const args = [process.argv[1], "ask", "--url", process.argv[2], "--model", process.argv[3], "--detail", process.argv[4]]; const add = (flag, val) => { if (val) args.push(flag, val); }; add("--effort", process.argv[5]); add("--cache-key", process.argv[6]); add("--workspace", process.argv[7]); add("--system", process.env.RELAY_SYSTEM); add("--image", process.argv[8]); add("--file", process.argv[9]); add("--mcp", process.argv[10]); add("--mcp-server", process.argv[11]); if (process.argv[12] === "1") args.push("--stream"); if (process.argv[13] === "1") args.push("--json"); if (process.env.RELAY_PROMPT) args.push(process.env.RELAY_PROMPT); const r = spawnSync(process.execPath, args, { stdio: "inherit" }); process.exit(r.status ?? 1);' \
	"$(CLI)" "$(URL)" "$(MODEL)" "$(DETAIL)" "$(EFFORT)" "$(CACHE_KEY)" "$(WORKSPACE)" "$(IMAGE)" "$(FILE)" "$(MCP)" "$(MCP_SERVER)" "$(STREAM)" "$(JSON)"

link:
	@mkdir -p "$(BIN_DIR)"
	@chmod +x "$(CURDIR)/bin/"*.mjs
	@ln -sf "$(CURDIR)/bin/llm-relay.mjs" "$(BIN_DIR)/llm-relay"
	@ln -sf "$(CURDIR)/bin/llm-relay-ask.mjs" "$(BIN_DIR)/llm-relay-ask"
	@ln -sf "$(CURDIR)/bin/llm-relay-daemon.mjs" "$(BIN_DIR)/llm-relay-daemon"
	@ln -sf "$(CURDIR)/bin/llm-relay-mcp.mjs" "$(BIN_DIR)/llm-relay-mcp"
	@echo "Linked llm-relay binaries into $(BIN_DIR)"

unlink:
	@rm -f "$(BIN_DIR)/llm-relay" "$(BIN_DIR)/llm-relay-ask" "$(BIN_DIR)/llm-relay-daemon" "$(BIN_DIR)/llm-relay-mcp"
	@echo "Removed llm-relay symlinks from $(BIN_DIR)"

test:
	@"$(NODE)" --test test/*.test.mjs
