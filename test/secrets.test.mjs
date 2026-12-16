import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createTemplateConfig, loadConfigFile, normalizeConfig } from "../src/config.mjs";
import {
  createSecretResolver,
  hasKeychainSecret,
  promptKeychainSecret,
  readKeychainSecret,
  scrubCredentialText,
  writeKeychainSecret
} from "../src/secrets.mjs";
import { createRelayServer } from "../src/server.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("hasKeychainSecret performs metadata-only lookup without -w flag", () => {
  const calls = [];
  const found = hasKeychainSecret("llm-relay", "primary", {
    execFileSyncImpl: (bin, args) => {
      calls.push({ bin, args });
      return "keychain metadata only";
    }
  });
  assert.equal(found, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["find-generic-password", "-s", "llm-relay", "-a", "primary"]);
  assert.ok(!calls[0].args.includes("-w"), "check-key must never pass -w");

  const missing = hasKeychainSecret("llm-relay", "missing", {
    execFileSyncImpl: () => {
      const err = new Error("exit 44");
      err.status = 44;
      err.stderr = "The specified item could not be found in the keychain.";
      throw err;
    }
  });
  assert.equal(missing, false);
});

test("promptKeychainSecret delegates interactive password entry directly to security -w", () => {
  const calls = [];
  promptKeychainSecret("llm-relay", "primary", {
    spawnSyncImpl: (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return { status: 0 };
    }
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    "add-generic-password",
    "-U",
    "-s",
    "llm-relay",
    "-a",
    "primary",
    "-w"
  ]);
  assert.equal(calls[0].opts.stdio, "inherit");
});

test("writeKeychainSecret treats exit 0 with stderr from security -i as failure", () => {
  assert.throws(
    () =>
      writeKeychainSecret("llm-relay", "primary", "sk-secret-123", {
        spawnSyncImpl: () => ({
          status: 0,
          stderr: "security: SecKeychainItemCreateFromContent: User interaction is not allowed.\n"
        })
      }),
    /User interaction is not allowed/
  );

  assert.throws(
    () => writeKeychainSecret("-bad", "primary", "sk-secret-123"),
    /cannot start with '-'/
  );

  let seenInput = "";
  writeKeychainSecret("llm-relay", "primary", "sk-secret-123", {
    spawnSyncImpl: (bin, args, opts) => {
      seenInput = opts.input;
      return { status: 0, stderr: "" };
    }
  });
  assert.match(seenInput, /^add-generic-password -U -s "llm-relay" -a "primary" -X [0-9a-f]+\n$/);
  assert.ok(!seenInput.includes("sk-secret-123"));
});

test("createSecretResolver enforces Keychain-only by default, caches, and clears cleanly", () => {
  let reads = 0;
  const resolver = createSecretResolver({
    readKeychain: (s, a) => {
      reads += 1;
      return `kc-secret-${s}-${a}-${reads}`;
    }
  });

  // Rejects non-Keychain sources by default
  assert.throws(
    () => resolver.resolve({ apiKey: "inline-key" }, "upstream:primary"),
    /Non-Keychain secret source/
  );
  assert.throws(
    () => resolver.resolve({ envVar: "SOME_KEY" }, "upstream:primary"),
    /Non-Keychain secret source/
  );

  const first = resolver.resolve({ keychainService: "llm-relay", keychainAccount: "primary" });
  const second = resolver.resolve({ keychainService: "llm-relay", keychainAccount: "primary" });
  assert.equal(first, second);
  assert.equal(reads, 1);
  assert.ok(resolver.getLoadedSecrets().includes(first));

  resolver.clear();
  assert.deepEqual(resolver.getLoadedSecrets(), []);
  const third = resolver.resolve({ keychainService: "llm-relay", keychainAccount: "primary" });
  assert.notEqual(third, first);
  assert.equal(reads, 2);
});

test("readKeychainSecret rejects empty password and scrubCredentialText masks secrets and tokens", () => {
  assert.throws(
    () =>
      readKeychainSecret("llm-relay", "empty", {
        execFileSyncImpl: () => "\n"
      }),
    /is empty/
  );

  const scrubbed = scrubCredentialText(
    "Upstream failed with Authorization: Bearer supersecretvalue123 and sk-proj-ABCDEFGHIJKLMNOPQRSTUV",
    ["custom-raw-secret-999"]
  );
  assert.ok(!scrubbed.includes("supersecretvalue123"));
  assert.ok(!scrubbed.includes("sk-proj-ABCDEFGHIJKLMNOPQRSTUV"));

  const exactScrubbed = scrubCredentialText("leaked custom-raw-secret-999 here", [
    "custom-raw-secret-999"
  ]);
  assert.equal(exactScrubbed, "leaked [redacted-credential] here");
});

test("CLI set-key rejects non-TTY stdin so plaintext keys never enter Node", () => {
  const result = spawnSync(
    process.execPath,
    [path.join(PROJECT_ROOT, "bin", "llm-relay.mjs"), "set-key", "test-non-tty"],
    {
      input: "sk-must-never-be-read-in-node\n",
      encoding: "utf8"
    }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Interactive TTY required/i);
  assert.match(result.stderr, /\/usr\/bin\/security/);
  assert.ok(!result.stdout.includes("Stored API key"));
  assert.ok(!result.stderr.includes("sk-must-never-be-read-in-node"));
});

test("production config loaders strictly reject non-Keychain secret sources even if allowInsecureSecretSources is set", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-strict-secrets-"));
  try {
    const cases = [
      { apiKey: "sk-inline-secret" },
      { envVar: "OPENAI_API_KEY" },
      { apiKeyFile: path.join(dir, "key.txt") }
    ];
    for (const badUpstream of cases) {
      const raw = {
        ...createTemplateConfig(),
        allowInsecureSecretSources: true,
        upstreams: {
          primary: {
            baseUrl: "https://api.openai.com/v1",
            ...badUpstream
          }
        }
      };
      const cfgPath = path.join(dir, "bad.json");
      fs.writeFileSync(cfgPath, JSON.stringify(raw));
      assert.throws(() => normalizeConfig(raw), /non-Keychain secret source/i);
      assert.throws(() => loadConfigFile(cfgPath), /non-Keychain secret source/i);
      assert.throws(() => createRelayServer(raw), /non-Keychain secret source/i);
    }

    const badLocalRaw = {
      ...createTemplateConfig(),
      allowInsecureSecretSources: true,
      localAuthToken: "inline-local-secret"
    };
    assert.throws(() => normalizeConfig(badLocalRaw), /Inline localAuthToken string is disallowed/i);

    const relay = createRelayServer(createTemplateConfig());
    assert.throws(
      () =>
        relay.updateConfig({
          ...createTemplateConfig(),
          allowInsecureSecretSources: true,
          upstreams: {
            primary: { baseUrl: "https://api.openai.com/v1", apiKey: "sk-reload-secret" }
          }
        }),
      /non-Keychain secret source/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
