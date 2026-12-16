#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_RELAY_URL,
  getRelayHealth,
  runAskCli
} from "../src/client.mjs";
import {
  DEFAULT_CONFIG_PATH,
  createTemplateConfig,
  expandHome,
  loadConfigFile,
  normalizeConfig
} from "../src/config.mjs";
import { applyTextFilter, compileFilterRules } from "../src/filter.mjs";
import { installLaunchAgent, uninstallLaunchAgent } from "../src/launchd.mjs";
import { McpBridgeManager } from "../src/mcp-client.mjs";
import {
  hasKeychainSecret,
  promptKeychainSecret
} from "../src/secrets.mjs";
import { loadWorkspaceInstructions } from "../src/workspace-docs.mjs";

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(BIN_DIR, "llm-relay-daemon.mjs");
const MCP_SCRIPT = path.join(BIN_DIR, "llm-relay-mcp.mjs");

function resolveStableNodePath() {
  // Prefer Homebrew's unversioned symlink over Cellar/<version> so `brew upgrade node`
  // doesn't break launchd plists or mcp_config.json.
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (fs.realpathSync(candidate) === fs.realpathSync(process.execPath)) {
        return candidate;
      }
    } catch {
      // Ignore missing candidates.
    }
  }
  return process.execPath;
}

const MAIN_HELP = `Usage: llm-relay <command> [options]

Commands:
  init [--config <path>] [--force]        Create default ~/.config/llm-relay/config.json (0600)
  set-key [account] [--service <name>]    Store upstream API key in macOS Keychain (hidden prompt)
  check-key [account] [--service <n>]     Verify Keychain entry exists (never prints key)
  start [--config <path>]                 Run relay daemon in foreground
  health [--url <url>]                    Query local relay /healthz status
  test-filter [--config <path>] <text>    Test configured regexp response filter on sample text
  inspect-workspace [dir] [--config <p>]  Show AGENTS.md / CLAUDE.md files loaded for a workspace
  check-mcp [--config <path>]             Connect to downstream MCP servers (e.g. codegraph) and list tools
  ask [options] [prompt...]               Send text/files/images through the relay
  install-launchd [--config <path>]       Install and start macOS LaunchAgent
  uninstall-launchd                       Stop and remove macOS LaunchAgent
  mcp-snippet [--url <url>]               Print MCP client config JSON snippet
`;

function getFlagValue(argv, flags, fallback = undefined) {
  for (let i = 0; i < argv.length; i++) {
    if (flags.includes(argv[i])) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${argv[i]}`);
      }
      return argv[i + 1];
    }
  }
  return fallback;
}

function stripFlags(argv, valuedFlags = [], boolFlags = []) {
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (valuedFlags.includes(argv[i])) {
      i += 1;
      continue;
    }
    if (boolFlags.includes(argv[i])) {
      continue;
    }
    positional.push(argv[i]);
  }
  return positional;
}

function loadConfigOrDefault(configPath) {
  if (configPath) {
    return loadConfigFile(configPath).config;
  }
  const defaultPath = expandHome(process.env.LLM_RELAY_CONFIG || DEFAULT_CONFIG_PATH);
  return fs.existsSync(defaultPath)
    ? loadConfigFile(defaultPath).config
    : normalizeConfig(createTemplateConfig());
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(MAIN_HELP);
    return;
  }

  if (cmd === "init") {
    const targetPath = expandHome(
      getFlagValue(rest, ["--config", "-c"], process.env.LLM_RELAY_CONFIG || DEFAULT_CONFIG_PATH)
    );
    const force = rest.includes("--force");
    if (fs.existsSync(targetPath) && !force) {
      process.stderr.write(
        `Config already exists at ${targetPath}. Pass --force to overwrite.\n`
      );
      process.exitCode = 1;
      return;
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      targetPath,
      `${JSON.stringify(createTemplateConfig(), null, 2)}\n`,
      { mode: 0o600 }
    );
    process.stdout.write(`Created ${targetPath} (mode 0600)\n`);
    return;
  }

  if (cmd === "set-key") {
    const service = getFlagValue(rest, ["--service", "-s"], "llm-relay");
    const pos = stripFlags(rest, ["--service", "-s"]);
    const account = pos[0] || "primary";
    if (!process.stdin.isTTY) {
      throw new Error(
        'Interactive TTY required for "llm-relay set-key" so plaintext secrets never enter Node. Provision directly via /usr/bin/security add-generic-password instead.'
      );
    }
    // Delegate password entry directly to macOS security so plaintext never enters Node.
    promptKeychainSecret(service, account);
    process.stdout.write(`Stored API key in macOS Keychain (${service}/${account}).\n`);
    return;
  }

  if (cmd === "check-key") {
    const service = getFlagValue(rest, ["--service", "-s"], "llm-relay");
    const pos = stripFlags(rest, ["--service", "-s"]);
    const account = pos[0] || "primary";
    const exists = hasKeychainSecret(service, account);
    if (!exists) {
      throw new Error(`Keychain item (${service}/${account}) not found.`);
    }
    process.stdout.write(`OK: Keychain item (${service}/${account}) exists (metadata check).\n`);
    return;
  }

  if (cmd === "start") {
    const child = spawnSync(process.execPath, [DAEMON_SCRIPT, ...rest], {
      stdio: "inherit"
    });
    process.exitCode = child.status ?? 1;
    return;
  }

  if (cmd === "health") {
    const relayUrl = getFlagValue(
      rest,
      ["--url"],
      process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL
    );
    const status = await getRelayHealth({ relayUrl });
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  if (cmd === "test-filter") {
    const configPath = getFlagValue(rest, ["--config", "-c"]);
    const pos = stripFlags(rest, ["--config", "-c"]);
    const sample = pos.join(" ");
    if (!sample) {
      throw new Error("Usage: llm-relay test-filter [--config <path>] <sample text>");
    }
    const config = loadConfigOrDefault(configPath);
    const compiled = compileFilterRules(config.responseFilter);
    const result = applyTextFilter(sample, compiled);
    process.stdout.write(
      `${JSON.stringify(
        {
          input: sample,
          output: result.text,
          matchedRules: result.matchedRules,
          activeRuleCount: compiled.rules.length
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (cmd === "inspect-workspace") {
    const configPath = getFlagValue(rest, ["--config", "-c"]);
    const pos = stripFlags(rest, ["--config", "-c"]);
    const targetDir = pos[0] || process.cwd();
    const config = loadConfigOrDefault(configPath);
    const docs = loadWorkspaceInstructions(targetDir, {
      allowedRoots: config.workspaceContext.allowedRoots,
      fileNames: config.workspaceContext.fileNames,
      extraFiles: config.workspaceContext.extraFiles,
      maxTotalChars: config.workspaceContext.maxTotalChars
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          workspaceDir: docs.workspaceDir,
          files: docs.files,
          totalChars: docs.text.length,
          truncated: docs.truncated
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (cmd === "check-mcp") {
    const configPath = getFlagValue(rest, ["--config", "-c"]);
    const config = loadConfigOrDefault(configPath);
    const manager = new McpBridgeManager(config.mcpBridge, {
      selfHost: config.host,
      selfPort: config.port
    });
    try {
      const toolSet = await manager.listTools();
      process.stdout.write(
        `${JSON.stringify(
          {
            configuredServers: manager.getConfiguredServerNames(),
            tools: toolSet.openAiTools.map((t) => ({
              name: t.function.name,
              description: t.function.description.slice(0, 140)
            })),
            hasInstructions: Boolean(toolSet.instructionsText),
            errors: toolSet.errors
          },
          null,
          2
        )}\n`
      );
      if (toolSet.errors.length > 0) {
        process.exitCode = 1;
      }
    } finally {
      manager.closeAll();
    }
    return;
  }

  if (cmd === "ask") {
    const code = await runAskCli(rest);
    process.exitCode = code;
    return;
  }

  if (cmd === "install-launchd") {
    const configPath = expandHome(
      getFlagValue(rest, ["--config", "-c"], process.env.LLM_RELAY_CONFIG || DEFAULT_CONFIG_PATH)
    );
    if (!fs.existsSync(configPath)) {
      throw new Error(
        `Config file not found at ${configPath}. Run "llm-relay init" first.`
      );
    }
    const info = installLaunchAgent({
      nodePath: resolveStableNodePath(),
      daemonScriptPath: DAEMON_SCRIPT,
      configPath
    });
    process.stdout.write(
      `Installed and started LaunchAgent ${info.label}\nPlist: ${info.plistPath}\nLogs:  ${info.logDir}\n`
    );
    return;
  }

  if (cmd === "uninstall-launchd") {
    const info = uninstallLaunchAgent();
    process.stdout.write(`Removed LaunchAgent ${info.label} (${info.plistPath})\n`);
    return;
  }

  if (cmd === "mcp-snippet") {
    const relayUrl = getFlagValue(
      rest,
      ["--url"],
      process.env.LLM_RELAY_URL || DEFAULT_RELAY_URL
    );
    const snippet = {
      mcpServers: {
        "llm-relay": {
          command: resolveStableNodePath(),
          args: [MCP_SCRIPT],
          env: {
            LLM_RELAY_URL: relayUrl
          }
        }
      }
    };
    process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "llm-relay --help".`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
});
