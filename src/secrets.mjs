import { execFileSync, spawnSync } from "node:child_process";

const SECURITY_BIN = "/usr/bin/security";

function validateKeychainIdentifier(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Keychain ${fieldName} is required`);
  }
  if (/[\r\n"\\]/.test(value)) {
    throw new Error(
      `Keychain ${fieldName} cannot contain quotes, backslashes, or newlines`
    );
  }
  if (value.startsWith("-")) {
    throw new Error(`Keychain ${fieldName} cannot start with '-'`);
  }
}

/**
 * Metadata-only Keychain existence check (omits -w so the secret value is never retrieved).
 */
export function hasKeychainSecret(service, account, options = {}) {
  validateKeychainIdentifier(service, "service");
  validateKeychainIdentifier(account, "account");
  const execImpl = options.execFileSyncImpl || execFileSync;

  try {
    execImpl(
      SECURITY_BIN,
      ["find-generic-password", "-s", service, "-a", account],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    return true;
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : err?.message || "";
    if (/could not be found|SecKeychainSearchCopyNext/i.test(stderr) || err?.status === 44) {
      return false;
    }
    throw new Error(
      `Failed to check Keychain item (${service}/${account}): ${stderr || "unknown error"}`
    );
  }
}

export function readKeychainSecret(service, account, options = {}) {
  validateKeychainIdentifier(service, "service");
  validateKeychainIdentifier(account, "account");
  const execImpl = options.execFileSyncImpl || execFileSync;

  try {
    const stdout = execImpl(
      SECURITY_BIN,
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    const trimmed = stdout.replace(/\r?\n$/, "");
    if (!trimmed) {
      throw new Error(`Keychain item "${service}/${account}" is empty`);
    }
    return trimmed;
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : err?.message || "";
    throw new Error(
      `Failed to read Keychain secret (${service}/${account}): ${stderr || "not found"}`
    );
  }
}

/**
 * Delegates interactive password entry directly to macOS /usr/bin/security (-w as final arg)
 * so the plaintext secret never passes through Node.js memory.
 */
export function promptKeychainSecret(service, account, options = {}) {
  validateKeychainIdentifier(service, "service");
  validateKeychainIdentifier(account, "account");
  const spawnImpl = options.spawnSyncImpl || spawnSync;

  const result = spawnImpl(
    SECURITY_BIN,
    ["add-generic-password", "-U", "-s", service, "-a", account, "-w"],
    {
      stdio: "inherit"
    }
  );
  if (result.error) {
    throw new Error(
      `Failed to launch ${SECURITY_BIN} for (${service}/${account}): ${result.error.message}`
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Keychain provisioning failed for (${service}/${account}) with exit status ${result.status}`
    );
  }
}

export function writeKeychainSecret(service, account, secret, options = {}) {
  validateKeychainIdentifier(service, "service");
  validateKeychainIdentifier(account, "account");
  if (typeof secret !== "string" || !secret) {
    throw new Error("Secret must be a non-empty string");
  }

  const spawnImpl = options.spawnSyncImpl || spawnSync;
  // Pass secret as hex via `security -i` stdin so it never appears in process argv (`ps`).
  // Note: macOS `security -i` can exit 0 even when a subcommand fails, so check stderr too.
  const hex = Buffer.from(secret, "utf8").toString("hex");
  const commandLine = `add-generic-password -U -s "${service}" -a "${account}" -X ${hex}\n`;

  const result = spawnImpl(SECURITY_BIN, ["-i"], {
    input: commandLine,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"]
  });

  if (result.error) {
    throw new Error(
      `Failed to store Keychain secret (${service}/${account}): ${result.error.message}`
    );
  }
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  if (result.status !== 0 || stderr.length > 0) {
    throw new Error(
      `Failed to store Keychain secret (${service}/${account}): ${stderr || `exit status ${result.status}`}`
    );
  }
}

const GENERIC_CREDENTIAL_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:authorization|x-api-key|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgsk_[A-Za-z0-9]{16,}\b/g
];

export function scrubExactSecrets(text, secrets = []) {
  if (typeof text !== "string" || !text || !Array.isArray(secrets) || secrets.length === 0) {
    return text;
  }
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[redacted-credential]");
    }
  }
  return out;
}

export function valueContainsLoadedSecret(value, secrets = [], seen = new WeakSet()) {
  if (!Array.isArray(secrets) || secrets.length === 0) return false;
  if (typeof value === "string") {
    for (const secret of secrets) {
      if (typeof secret === "string" && secret.length >= 6 && value.includes(secret)) {
        return true;
      }
    }
    return false;
  }
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsLoadedSecret(item, secrets, seen));
  }
  for (const [k, v] of Object.entries(value)) {
    if (valueContainsLoadedSecret(k, secrets, seen) || valueContainsLoadedSecret(v, secrets, seen)) {
      return true;
    }
  }
  return false;
}

export function scrubObjectExactSecrets(value, secrets = [], seen = new WeakSet()) {
  if (!Array.isArray(secrets) || secrets.length === 0) return value;
  if (typeof value === "string") {
    return scrubExactSecrets(value, secrets);
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = scrubObjectExactSecrets(value[i], secrets, seen);
    }
    return value;
  }
  for (const key of Object.keys(value)) {
    value[key] = scrubObjectExactSecrets(value[key], secrets, seen);
  }
  return value;
}

export function scrubCredentialText(text, secrets = []) {
  if (typeof text !== "string" || !text) return text;
  let out = scrubExactSecrets(text, secrets);
  for (const pattern of GENERIC_CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, "[redacted-credential]");
  }
  return out;
}

export function createSecretResolver(options = {}) {
  const cache = new Map();
  const loadedSecrets = new Set();
  const readKeychain = options.readKeychain || readKeychainSecret;

  const remember = (val) => {
    if (typeof val === "string" && val.length >= 6) {
      loadedSecrets.add(val);
    }
    return val;
  };

  return {
    clear() {
      cache.clear();
      loadedSecrets.clear();
    },

    getLoadedSecrets() {
      return [...loadedSecrets];
    },

    resolve(spec, label = "secret") {
      if (!spec || typeof spec !== "object") {
        throw new Error(`Invalid secret spec for ${label}`);
      }

      if (spec.apiKey || spec.envVar || spec.apiKeyFile) {
        throw new Error(
          `Non-Keychain secret source configured for ${label}; use macOS Keychain (keychainService/keychainAccount)`
        );
      }

      if (spec.keychainService && spec.keychainAccount) {
        const cacheKey = `kc:${spec.keychainService}:${spec.keychainAccount}`;
        if (cache.has(cacheKey)) return cache.get(cacheKey);
        const val = readKeychain(spec.keychainService, spec.keychainAccount);
        cache.set(cacheKey, val);
        return remember(val);
      }
      throw new Error(
        `No Keychain secret source configured for ${label} (set keychainService and keychainAccount)`
      );
    }
  };
}
