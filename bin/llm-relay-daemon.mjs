#!/usr/bin/env node
import { DEFAULT_CONFIG_PATH, loadConfigFile } from "../src/config.mjs";
import { createRelayServer } from "../src/server.mjs";

function parseDaemonArgs(argv) {
  let configPath = process.env.LLM_RELAY_CONFIG || DEFAULT_CONFIG_PATH;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" || argv[i] === "-c") {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${argv[i]}`);
      }
      configPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === "-h" || argv[i] === "--help") {
      process.stdout.write("Usage: llm-relay-daemon [--config <path>]\n");
      process.exit(0);
    }
  }
  return { configPath };
}

async function main() {
  const { configPath } = parseDaemonArgs(process.argv.slice(2));
  const loaded = loadConfigFile(configPath);
  const relay = createRelayServer(loaded.config);
  const address = await relay.listen();

  process.stderr.write(
    `[llm-relay] listening on http://${address.address}:${address.port} (config: ${loaded.configPath})\n`
  );

  process.on("SIGHUP", () => {
    try {
      const reloaded = loadConfigFile(loaded.configPath);
      relay.updateConfig(reloaded.config);
      process.stderr.write(`[llm-relay] reloaded config from ${loaded.configPath}\n`);
    } catch (err) {
      process.stderr.write(`[llm-relay] config reload failed: ${err.message}\n`);
    }
  });

  const shutdown = async (signal) => {
    process.stderr.write(`[llm-relay] received ${signal}, shutting down...\n`);
    try {
      await relay.close();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`[llm-relay] shutdown error: ${err.message}\n`);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(`[llm-relay] fatal: ${err.message}\n`);
  process.exit(1);
});
