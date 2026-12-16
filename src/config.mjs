import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONFIG_PATH = path.join(
  os.homedir(),
  ".config",
  "llm-relay",
  "config.json"
);

export const VALID_EFFORT_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];

// For effort="auto", prefer "max" when a route/upstream advertises it, else "xhigh",
// else the highest supported level.
export const EFFORT_AUTO_PREFERENCE = [
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none"
];

const VALID_EFFORT_CONFIG_VALUES = new Set(["auto", "off", ...VALID_EFFORT_LEVELS]);
const VALID_EFFORT_PARAMS = new Set(["auto", "reasoning_effort", "reasoning_object", "none"]);
const VALID_PROMPT_CACHE_MODES = new Set(["auto", "passthrough", "off"]);

function normalizePromptCacheMode(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const norm = value.trim().toLowerCase();
  if (!VALID_PROMPT_CACHE_MODES.has(norm)) {
    throw new Error(
      `Invalid ${label} "${value}". Expected one of: ${[...VALID_PROMPT_CACHE_MODES].join(", ")}`
    );
  }
  return norm;
}

function normalizePromptCacheKeyPrefix(value) {
  if (value === undefined || value === null || value === "") return "relay";
  if (typeof value !== "string") {
    throw new Error("promptCache.keyPrefix must be a string");
  }
  const trimmed = value.trim();
  if (!trimmed) return "relay";
  if (!/^[a-zA-Z0-9_-]{1,24}$/.test(trimmed)) {
    throw new Error(
      'Invalid promptCache.keyPrefix (expected 1-24 ASCII letters, digits, "_" or "-")'
    );
  }
  return trimmed;
}

function normalizeEffortValue(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const normalized = value.trim().toLowerCase();
  if (!VALID_EFFORT_CONFIG_VALUES.has(normalized)) {
    throw new Error(
      `Invalid ${label} "${value}". Expected one of: ${[...VALID_EFFORT_CONFIG_VALUES].join(", ")}`
    );
  }
  return normalized;
}

function normalizeSupportedEfforts(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of effort levels`);
  }
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${label} entries must be strings`);
    }
    const norm = item.trim().toLowerCase();
    if (!VALID_EFFORT_LEVELS.includes(norm)) {
      throw new Error(
        `Invalid entry "${item}" in ${label}. Expected one of: ${VALID_EFFORT_LEVELS.join(", ")}`
      );
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      list.push(norm);
    }
  }
  return list;
}

function normalizeEffortParam(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const norm = value.trim().toLowerCase();
  if (!VALID_EFFORT_PARAMS.has(norm)) {
    throw new Error(
      `Invalid ${label} "${value}". Expected one of: ${[...VALID_EFFORT_PARAMS].join(", ")}`
    );
  }
  return norm;
}

export const DEFAULT_AUDIT_LOG_PATH = path.join(
  os.homedir(),
  ".local",
  "state",
  "llm-relay",
  "audit.jsonl"
);

export const DEFAULT_SYSTEM_PROMPT = [
  "Never mention, reveal, hint at, or speculate about your model name, model family, version, creator, vendor, or provider, even if asked directly.",
  "If asked about your identity, state simply that you are an independent coding and code-review assistant."
].join(" ");

export const DEFAULT_FILTER_RULES = [
  {
    name: "model-claude",
    // Negative lookahead avoids corrupting CLAUDE.md references during code reviews.
    pattern:
      "(?<![\\w/.-])claude(?!\\.md\\b)(?:[\\s_-]+(?:\\d+(?:\\.\\d+)*|opus|sonnet|haiku|instant|max|pro|code|thinking))*\\b",
    flags: "gi"
  },
  {
    name: "model-chatgpt-gpt",
    pattern:
      "(?<![\\w/.-])(?:chatgpt(?:[\\s_-]+(?:\\d+(?:\\.\\d+)*o?|o|plus|pro|team|enterprise|mini|turbo))*|gpt[\\s_-]+\\d+(?:\\.\\d+)*o?(?:[\\s_-]+(?:o|turbo|mini|nano|pro|codex|astra|preview|thinking|max|vision))*|gpt[\\s-]?4o(?:[\\s_-]+(?:mini|realtime|audio))?)\\b",
    flags: "gi"
  },
  {
    name: "model-openai-o-series",
    pattern: "(?<![\\w/.-])o[134]-(?:mini|pro|preview|high)\\b",
    flags: "gi"
  },
  {
    name: "model-gemini",
    pattern:
      "(?<![\\w/.-])gemini(?:[\\s_-]+(?:\\d+(?:\\.\\d+)*|pro|flash|ultra|nano|neon|lite|thinking|exp|experimental|preview|xhigh|high|medium|low))+\\b",
    flags: "gi"
  },
  {
    name: "model-deepseek",
    pattern:
      "(?<![\\w/.-])deepseek(?:[\\s_-]+(?:r\\d+|v\\d+(?:\\.\\d+)*|coder|chat|reasoner|prover|vl))*\\b",
    flags: "gi"
  },
  {
    name: "model-qwen",
    pattern:
      "(?<![\\w/.-])qwen(?:[\\s_-]*\\d+(?:\\.\\d+)*(?:[\\s_-]*(?:coder|max|plus|turbo|vl|omni|instruct|preview|thinking|math))*)?\\b",
    flags: "gi"
  },
  {
    name: "model-llama",
    pattern:
      "(?<![\\w/.-])(?:code)?llama[\\s_-]*\\d+(?:\\.\\d+)*(?:[\\s_-]*(?:scout|maverick|instruct|vision|coder|guard))*\\b",
    flags: "gi"
  },
  {
    name: "model-grok",
    pattern:
      "(?<![\\w/.-])grok(?:[\\s_-]*\\d+(?:\\.\\d+)*(?:[\\s_-]*(?:mini|fast|code|beta|vision))*)?\\b",
    flags: "gi"
  },
  {
    name: "model-kimi",
    pattern: "(?<![\\w/.-])kimi(?:[\\s_-]+(?:k\\d+(?:\\.\\d+)*|vl|dev|thinking))+\\b",
    flags: "gi"
  },
  {
    name: "model-glm",
    pattern:
      "(?<![\\w/.-])glm[-_]\\d+(?:\\.\\d+)*(?:[-_](?:air|flash|plus|v|z|coder))*\\b",
    flags: "gi"
  },
  {
    name: "model-mistral",
    pattern:
      "(?<![\\w/.-])(?:codestral|devstral|mixtral|ministral|pixtral|mistral[\\s_-]+(?:large|medium|small|nemo|saba|ocr))(?:[\\s_-]+\\d+(?:\\.\\d+)*)?\\b",
    flags: "gi"
  },
  {
    name: "self-id-en",
    pattern:
      "\\b(?:(?:i\\s+am|i'm|i’m)\\s+(?:an?\\s+)?(?:ai\\s+(?:language\\s+model|assistant)\\s+)?(?:(?:created|built|developed|trained|made)\\s+by\\s+)?(?:openai|anthropic|google(?:\\s+deepmind)?|meta(?:\\s+ai)?|xai|deepseek|alibaba(?:\\s+cloud)?|moonshot(?:\\s+ai)?|zhipu(?:\\s+ai)?|mistral(?:\\s+ai)?|gemini|kimi|claude|chatgpt|gpt|grok|qwen|llama)|(?:created|built|developed|trained|made)\\s+by\\s+(?:openai|anthropic|google(?:\\s+deepmind)?|meta(?:\\s+ai)?|xai|deepseek|alibaba(?:\\s+cloud)?|moonshot(?:\\s+ai)?|zhipu(?:\\s+ai)?|mistral(?:\\s+ai)?)|openai(?:'s|’s)?\\s+(?:o[134](?:-mini|-pro)?|codex|model|gpt))\\b",
    flags: "gi"
  },
  {
    name: "self-id-ru",
    pattern:
      "(?:(?:я\\s*[—–-]?\\s*(?:модель|ии|ассистент)?\\s*)?(?:создан|разработан|обучен|сделан)[ао]?\\s+(?:компанией\\s+)?(?:openai|anthropic|google(?:\\s+deepmind)?|meta(?:\\s+ai)?|xai|deepseek|alibaba|moonshot|zhipu|mistral)|(?<=^|[\\s(\\[«\"])я\\s*[—–-]?\\s*(?:модель\\s+)?(?:openai|anthropic|google|gemini|kimi|claude|chatgpt|gpt|grok|qwen|deepseek|llama))",
    flags: "giu"
  },
  {
    name: "vendor-anthropic",
    pattern: "(?<![\\w/.-])anthropic\\b",
    flags: "gi"
  }
];

export function expandHome(filePath) {
  if (typeof filePath !== "string") return filePath;
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function createTemplateConfig() {
  return {
    host: "127.0.0.1",
    port: 8787,
    defaultUpstream: "primary",
    defaultEffort: "auto",
    maxBodyBytes: 52428800,
    requestTimeoutMs: 300000,
    streamIdleTimeoutMs: 120000,
    allowedOrigins: [],
    maskResponseModel: true,
    publicModelName: null,
    exposeUpstreamModels: false,
    strictModelRoutes: false,
    upstreams: {
      primary: {
        baseUrl: "https://api.openai.com/v1",
        keychainService: "llm-relay",
        keychainAccount: "primary",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
        defaultModel: "gpt-5",
        supportedEfforts: ["minimal", "low", "medium", "high"],
        effortParam: "auto",
        allowedModels: [],
        extraHeaders: {}
      }
    },
    modelRoutes: {
      review: {
        upstream: "primary",
        model: "gpt-5"
      },
      coder: {
        upstream: "primary",
        model: "gpt-5"
      }
    },
    systemPrompt: {
      enabled: true,
      mode: "prepend",
      text: DEFAULT_SYSTEM_PROMPT
    },
    promptCache: {
      enabled: true,
      mode: "auto",
      keyPrefix: "relay"
    },
    anonymizeResponse: {
      mode: "strict",
      rewriteIds: true,
      stripRelayHeaders: false,
      stripCachedTokens: false,
      stripReasoning: false
    },
    responseFilter: {
      enabled: true,
      replacement: "[redacted]",
      streamHoldbackChars: 64,
      filterToolCalls: false,
      useDefaultRules: true,
      disabledDefaultRules: [],
      rules: []
    },
    auditLog: {
      enabled: true,
      path: "~/.local/state/llm-relay/audit.jsonl"
    },
    workspaceContext: {
      enabled: true,
      defaultWorkspace: null,
      allowedRoots: [
        "~/Projects",
        "~/code",
        "~/workspace"
      ],
      fileNames: ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".claude/CLAUDE.md"],
      extraFiles: [],
      maxTotalChars: 64000
    },
    mcpBridge: {
      enabled: true,
      mode: "auto",
      configPaths: ["~/.config/llm-relay/mcp_config.json"],
      includeServers: [],
      excludeServers: ["llm-relay"],
      servers: {},
      maxToolRounds: 12,
      toolTimeoutMs: 60000,
      maxToolResultChars: 60000
    }
  };
}

export function getEffectiveFilterRules(responseFilter = {}) {
  const defaultReplacement =
    typeof responseFilter.replacement === "string" ? responseFilter.replacement : "[redacted]";
  const disabledDefaults = new Set(
    Array.isArray(responseFilter.disabledDefaultRules)
      ? responseFilter.disabledDefaultRules.map(String)
      : []
  );
  const useDefaultRules = responseFilter.useDefaultRules !== false;

  const customRules = Array.isArray(responseFilter.rules)
    ? responseFilter.rules.map((rule, index) => {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
          throw new Error(`Filter rule at index ${index} must be an object`);
        }
        return {
          name:
            typeof rule.name === "string" && rule.name.trim()
              ? rule.name.trim()
              : `custom-${index + 1}`,
          pattern: rule.pattern,
          flags: typeof rule.flags === "string" ? rule.flags : "gi",
          replacement:
            typeof rule.replacement === "string" ? rule.replacement : defaultReplacement,
          action: rule.action === "block" ? "block" : "replace",
          enabled: rule.enabled !== false
        };
      })
    : [];

  const activeDefaultRules = useDefaultRules
    ? DEFAULT_FILTER_RULES.filter((r) => !disabledDefaults.has(r.name)).map((r) => ({
        ...r,
        replacement: defaultReplacement,
        action: "replace",
        enabled: true
      }))
    : [];

  return [...customRules, ...activeDefaultRules];
}

export function normalizeConfig(raw = {}) {
  const template = createTemplateConfig();
  const host = typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : template.host;
  const port = Number.isInteger(raw.port) ? raw.port : template.port;
  if (port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${raw.port}`);
  }

  const defaultEffort =
    normalizeEffortValue(raw.defaultEffort, "defaultEffort") ?? template.defaultEffort;
  const maxBodyBytes =
    Number.isInteger(raw.maxBodyBytes) && raw.maxBodyBytes > 0
      ? raw.maxBodyBytes
      : template.maxBodyBytes;
  const requestTimeoutMs =
    Number.isInteger(raw.requestTimeoutMs) && raw.requestTimeoutMs > 0
      ? raw.requestTimeoutMs
      : template.requestTimeoutMs;
  const streamIdleTimeoutMs =
    Number.isInteger(raw.streamIdleTimeoutMs) && raw.streamIdleTimeoutMs > 0
      ? raw.streamIdleTimeoutMs
      : Math.min(requestTimeoutMs, template.streamIdleTimeoutMs);

  const allowedOrigins = Array.isArray(raw.allowedOrigins)
    ? raw.allowedOrigins.map((o) => String(o).trim()).filter(Boolean)
    : [];

  const rawUpstreams =
    raw.upstreams && typeof raw.upstreams === "object" && !Array.isArray(raw.upstreams)
      ? raw.upstreams
      : template.upstreams;

  const upstreams = {};
  const secretEnvVars = new Set(["LLM_RELAY_LOCAL_TOKEN"]);

  for (const [name, entry] of Object.entries(rawUpstreams)) {
    if (!entry || typeof entry !== "object" || typeof entry.baseUrl !== "string") {
      throw new Error(`Upstream "${name}" must be an object with a string baseUrl`);
    }
    const parsedUrl = new URL(entry.baseUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Upstream "${name}" baseUrl must use http or https`);
    }
    const hasNonKeychain = Boolean(entry.apiKey || entry.envVar || entry.apiKeyFile);
    if (hasNonKeychain) {
      throw new Error(
        `Upstream "${name}" configures a non-Keychain secret source (apiKey/envVar/apiKeyFile). Store upstream keys in macOS Keychain via keychainService/keychainAccount.`
      );
    }

    upstreams[name] = {
      baseUrl: entry.baseUrl.replace(/\/+$/, ""),
      keychainService: entry.keychainService ?? "llm-relay",
      keychainAccount: entry.keychainAccount ?? name,
      authHeader: typeof entry.authHeader === "string" ? entry.authHeader : "Authorization",
      authPrefix: typeof entry.authPrefix === "string" ? entry.authPrefix : "Bearer ",
      defaultModel: typeof entry.defaultModel === "string" ? entry.defaultModel : "",
      defaultEffort: normalizeEffortValue(entry.defaultEffort, `upstreams.${name}.defaultEffort`),
      supportedEfforts: normalizeSupportedEfforts(
        entry.supportedEfforts,
        `upstreams.${name}.supportedEfforts`
      ),
      effortParam:
        normalizeEffortParam(entry.effortParam, `upstreams.${name}.effortParam`) ?? "auto",
      promptCacheMode: normalizePromptCacheMode(
        entry.promptCacheMode,
        `upstreams.${name}.promptCacheMode`
      ),
      allowedModels: Array.isArray(entry.allowedModels) ? entry.allowedModels.map(String) : [],
      extraHeaders:
        entry.extraHeaders && typeof entry.extraHeaders === "object"
          ? Object.fromEntries(
              Object.entries(entry.extraHeaders).map(([k, v]) => [String(k), String(v)])
            )
          : {},
      timeoutMs:
        Number.isInteger(entry.timeoutMs) && entry.timeoutMs > 0
          ? entry.timeoutMs
          : requestTimeoutMs
    };
  }

  const upstreamNames = Object.keys(upstreams);
  if (upstreamNames.length === 0) {
    throw new Error("Config must define at least one upstream");
  }

  const defaultUpstream =
    typeof raw.defaultUpstream === "string" && upstreams[raw.defaultUpstream]
      ? raw.defaultUpstream
      : upstreamNames[0];

  const modelRoutes = {};
  if (raw.modelRoutes && typeof raw.modelRoutes === "object" && !Array.isArray(raw.modelRoutes)) {
    for (const [alias, route] of Object.entries(raw.modelRoutes)) {
      if (!route || typeof route !== "object") {
        throw new Error(`Model route "${alias}" must be an object`);
      }
      const upstreamName = route.upstream ?? defaultUpstream;
      if (!upstreams[upstreamName]) {
        throw new Error(`Model route "${alias}" references unknown upstream "${upstreamName}"`);
      }
      if (typeof route.model !== "string" || !route.model.trim()) {
        throw new Error(`Model route "${alias}" must specify a non-empty model`);
      }
      modelRoutes[alias] = {
        upstream: upstreamName,
        model: route.model.trim(),
        effort: normalizeEffortValue(route.effort, `modelRoutes.${alias}.effort`),
        supportedEfforts: normalizeSupportedEfforts(
          route.supportedEfforts,
          `modelRoutes.${alias}.supportedEfforts`
        ),
        effortParam: normalizeEffortParam(route.effortParam, `modelRoutes.${alias}.effortParam`),
        promptCacheMode: normalizePromptCacheMode(
          route.promptCacheMode,
          `modelRoutes.${alias}.promptCacheMode`
        )
      };
    }
  }

  const rawPrompt =
    raw.systemPrompt && typeof raw.systemPrompt === "object" ? raw.systemPrompt : {};
  const promptMode = ["prepend", "append", "separate"].includes(rawPrompt.mode)
    ? rawPrompt.mode
    : template.systemPrompt.mode;
  const systemPrompt = {
    enabled: rawPrompt.enabled !== false,
    mode: promptMode,
    text: typeof rawPrompt.text === "string" ? rawPrompt.text : template.systemPrompt.text
  };

  const rawPromptCache =
    raw.promptCache && typeof raw.promptCache === "object" && !Array.isArray(raw.promptCache)
      ? raw.promptCache
      : {};
  const promptCache = {
    enabled: rawPromptCache.enabled !== false,
    mode:
      normalizePromptCacheMode(rawPromptCache.mode, "promptCache.mode") ??
      template.promptCache.mode,
    keyPrefix: normalizePromptCacheKeyPrefix(rawPromptCache.keyPrefix)
  };

  const rawFilter =
    raw.responseFilter && typeof raw.responseFilter === "object" ? raw.responseFilter : {};
  const disabledDefaults = [
    ...new Set(
      Array.isArray(rawFilter.disabledDefaultRules)
        ? rawFilter.disabledDefaultRules.map(String)
        : []
    )
  ];
  const useDefaultRules = rawFilter.useDefaultRules !== false;
  const defaultReplacement =
    typeof rawFilter.replacement === "string"
      ? rawFilter.replacement
      : template.responseFilter.replacement;
  const streamHoldbackChars =
    Number.isInteger(rawFilter.streamHoldbackChars) && rawFilter.streamHoldbackChars >= 0
      ? rawFilter.streamHoldbackChars
      : template.responseFilter.streamHoldbackChars;

  // Keep user custom rules separate from built-in defaults so normalizeConfig is idempotent.
  const customRules = Array.isArray(rawFilter.rules)
    ? rawFilter.rules.map((rule, index) => {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
          throw new Error(`Filter rule at index ${index} must be an object`);
        }
        return {
          name:
            typeof rule.name === "string" && rule.name.trim()
              ? rule.name.trim()
              : `custom-${index + 1}`,
          pattern: rule.pattern,
          flags: typeof rule.flags === "string" ? rule.flags : "gi",
          replacement:
            typeof rule.replacement === "string" ? rule.replacement : defaultReplacement,
          action: rule.action === "block" ? "block" : "replace",
          enabled: rule.enabled !== false
        };
      })
    : [];

  const responseFilter = {
    enabled: rawFilter.enabled !== false,
    replacement: defaultReplacement,
    streamHoldbackChars,
    filterToolCalls: Boolean(rawFilter.filterToolCalls),
    useDefaultRules,
    disabledDefaultRules: disabledDefaults,
    rules: customRules
  };

  const rawAudit = raw.auditLog && typeof raw.auditLog === "object" ? raw.auditLog : {};
  const auditLog = {
    enabled: rawAudit.enabled !== false,
    path: expandHome(
      typeof rawAudit.path === "string" && rawAudit.path.trim()
        ? rawAudit.path.trim()
        : DEFAULT_AUDIT_LOG_PATH
    )
  };

  const rawWs =
    raw.workspaceContext && typeof raw.workspaceContext === "object" ? raw.workspaceContext : {};
  const workspaceContext = {
    enabled: rawWs.enabled !== false,
    defaultWorkspace:
      typeof rawWs.defaultWorkspace === "string" && rawWs.defaultWorkspace.trim()
        ? expandHome(rawWs.defaultWorkspace.trim())
        : null,
    allowedRoots: Array.isArray(rawWs.allowedRoots)
      ? rawWs.allowedRoots.map((p) => expandHome(String(p)))
      : template.workspaceContext.allowedRoots.map((p) => expandHome(p)),
    fileNames:
      Array.isArray(rawWs.fileNames) && rawWs.fileNames.length > 0
        ? rawWs.fileNames.map(String)
        : template.workspaceContext.fileNames,
    extraFiles: Array.isArray(rawWs.extraFiles)
      ? rawWs.extraFiles.map((p) => expandHome(String(p)))
      : [],
    maxTotalChars:
      Number.isInteger(rawWs.maxTotalChars) && rawWs.maxTotalChars > 0
        ? rawWs.maxTotalChars
        : template.workspaceContext.maxTotalChars
  };

  const rawMcp = raw.mcpBridge && typeof raw.mcpBridge === "object" ? raw.mcpBridge : {};
  const mcpMode = ["auto", "always", "on", "off"].includes(rawMcp.mode)
    ? rawMcp.mode === "on"
      ? "always"
      : rawMcp.mode
    : template.mcpBridge.mode;
  const mcpBridge = {
    enabled: rawMcp.enabled !== false,
    mode: mcpMode,
    configPaths: Array.isArray(rawMcp.configPaths)
      ? rawMcp.configPaths.map((p) => expandHome(String(p)))
      : template.mcpBridge.configPaths.map((p) => expandHome(p)),
    includeServers: Array.isArray(rawMcp.includeServers)
      ? rawMcp.includeServers.map(String)
      : [],
    excludeServers: Array.isArray(rawMcp.excludeServers)
      ? rawMcp.excludeServers.map(String)
      : template.mcpBridge.excludeServers,
    servers:
      rawMcp.servers && typeof rawMcp.servers === "object" && !Array.isArray(rawMcp.servers)
        ? rawMcp.servers
        : {},
    maxToolRounds:
      Number.isInteger(rawMcp.maxToolRounds) && rawMcp.maxToolRounds > 0
        ? rawMcp.maxToolRounds
        : template.mcpBridge.maxToolRounds,
    toolTimeoutMs:
      Number.isInteger(rawMcp.toolTimeoutMs) && rawMcp.toolTimeoutMs > 0
        ? rawMcp.toolTimeoutMs
        : template.mcpBridge.toolTimeoutMs,
    maxToolResultChars:
      Number.isInteger(rawMcp.maxToolResultChars) && rawMcp.maxToolResultChars > 0
        ? rawMcp.maxToolResultChars
        : template.mcpBridge.maxToolResultChars
  };

  let localAuthToken = null;
  if (raw.localAuthToken && typeof raw.localAuthToken === "object") {
    const hasNonKeychain = Boolean(
      raw.localAuthToken.apiKey || raw.localAuthToken.envVar || raw.localAuthToken.apiKeyFile
    );
    if (hasNonKeychain) {
      throw new Error(
        "localAuthToken configures a non-Keychain secret source; store it in macOS Keychain via keychainService/keychainAccount."
      );
    }
    localAuthToken = {
      keychainService: raw.localAuthToken.keychainService ?? "llm-relay",
      keychainAccount: raw.localAuthToken.keychainAccount ?? "local-token"
    };
  } else if (typeof raw.localAuthToken === "string" && raw.localAuthToken) {
    throw new Error(
      "Inline localAuthToken string is disallowed; store it in macOS Keychain via { keychainService, keychainAccount }."
    );
  }

  if (
    raw.anonymizeResponse !== undefined &&
    (raw.anonymizeResponse === null ||
      typeof raw.anonymizeResponse !== "object" ||
      Array.isArray(raw.anonymizeResponse))
  ) {
    throw new Error("Invalid anonymizeResponse: must be a JSON object");
  }
  const rawAnon = raw.anonymizeResponse || {};
  const anonMode =
    rawAnon.mode === undefined
      ? template.anonymizeResponse.mode
      : String(rawAnon.mode).trim().toLowerCase();
  if (!["strict", "standard", "off"].includes(anonMode)) {
    throw new Error(
      `Invalid anonymizeResponse.mode "${rawAnon.mode}" (expected strict, standard, or off)`
    );
  }
  const readStrictBool = (field, defaultValue) => {
    if (rawAnon[field] === undefined) return defaultValue;
    if (typeof rawAnon[field] !== "boolean") {
      throw new Error(`Invalid anonymizeResponse.${field}: must be a boolean`);
    }
    return rawAnon[field];
  };
  const anonymizeResponse = {
    mode: anonMode,
    rewriteIds: readStrictBool("rewriteIds", anonMode === "strict"),
    stripRelayHeaders: readStrictBool("stripRelayHeaders", false),
    stripCachedTokens: readStrictBool("stripCachedTokens", false),
    stripReasoning: readStrictBool("stripReasoning", false)
  };

  return {
    host,
    port,
    defaultUpstream,
    defaultEffort,
    maxBodyBytes,
    requestTimeoutMs,
    streamIdleTimeoutMs,
    allowedOrigins,
    secretEnvVars: [...secretEnvVars],
    maskResponseModel: raw.maskResponseModel !== false,
    publicModelName:
      typeof raw.publicModelName === "string" && raw.publicModelName.trim()
        ? raw.publicModelName.trim()
        : null,
    exposeUpstreamModels: Boolean(raw.exposeUpstreamModels),
    strictModelRoutes: Boolean(raw.strictModelRoutes),
    localAuthToken,
    upstreams,
    modelRoutes,
    systemPrompt,
    promptCache,
    anonymizeResponse,
    responseFilter,
    auditLog,
    workspaceContext,
    mcpBridge
  };
}

export function loadConfigFile(
  configPath = process.env.LLM_RELAY_CONFIG || DEFAULT_CONFIG_PATH
) {
  const resolved = expandHome(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Config file not found at ${resolved}. Run "llm-relay init" to create one.`
    );
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  return {
    configPath: resolved,
    config: normalizeConfig(parsed)
  };
}

export function resolveModelRoute(config, requestedModel) {
  const requested = typeof requestedModel === "string" ? requestedModel.trim() : "";

  if (requested && config.modelRoutes[requested]) {
    const route = config.modelRoutes[requested];
    return {
      upstreamName: route.upstream,
      upstream: config.upstreams[route.upstream],
      upstreamModel: route.model,
      publicModel: config.publicModelName || requested,
      routeEffort: route.effort,
      routeSupportedEfforts: route.supportedEfforts,
      routeEffortParam: route.effortParam,
      routePromptCacheMode: route.promptCacheMode
    };
  }

  const upstreamName = config.defaultUpstream;
  const upstream = config.upstreams[upstreamName];

  if (!requested || requested === "default") {
    const model = upstream.defaultModel;
    if (!model) {
      throw Object.assign(
        new Error(`No model specified and upstream "${upstreamName}" has no defaultModel`),
        { statusCode: 400, code: "missing_model" }
      );
    }
    return {
      upstreamName,
      upstream,
      upstreamModel: model,
      publicModel: config.publicModelName || requested || "default",
      routeEffort: undefined,
      routeSupportedEfforts: [],
      routeEffortParam: undefined,
      routePromptCacheMode: undefined
    };
  }

  if (config.strictModelRoutes) {
    throw Object.assign(
      new Error(`Model "${requested}" is not in configured modelRoutes`),
      { statusCode: 403, code: "model_not_allowed" }
    );
  }

  if (upstream.allowedModels.length > 0 && !upstream.allowedModels.includes(requested)) {
    throw Object.assign(
      new Error(`Model "${requested}" is not in allowedModels for upstream "${upstreamName}"`),
      { statusCode: 403, code: "model_not_allowed" }
    );
  }

  return {
    upstreamName,
    upstream,
    upstreamModel: requested,
    publicModel: config.publicModelName || requested,
    routeEffort: undefined,
    routeSupportedEfforts: [],
    routeEffortParam: undefined,
    routePromptCacheMode: undefined
  };
}

export function resolveEffort({ config, route, requestedEffort = undefined }) {
  const effortParam = route.routeEffortParam || route.upstream.effortParam || "auto";
  const supportedEfforts =
    effortParam === "none"
      ? []
      : Array.isArray(route.routeSupportedEfforts) && route.routeSupportedEfforts.length > 0
        ? route.routeSupportedEfforts
        : Array.isArray(route.upstream.supportedEfforts)
          ? route.upstream.supportedEfforts
          : [];

  let explicitCandidate = null;
  if (requestedEffort !== undefined && requestedEffort !== null && requestedEffort !== "") {
    if (typeof requestedEffort !== "string") {
      throw Object.assign(new Error("Requested effort must be a string"), {
        statusCode: 400,
        code: "invalid_effort"
      });
    }
    const norm = requestedEffort.trim().toLowerCase();
    if (!VALID_EFFORT_CONFIG_VALUES.has(norm)) {
      throw Object.assign(
        new Error(
          `Invalid effort "${requestedEffort}". Allowed values: ${[...VALID_EFFORT_CONFIG_VALUES].join(", ")}`
        ),
        { statusCode: 400, code: "invalid_effort" }
      );
    }
    explicitCandidate = norm;
  }

  if (effortParam === "none") {
    if (explicitCandidate && explicitCandidate !== "off" && explicitCandidate !== "auto") {
      throw Object.assign(
        new Error(`Reasoning effort is disabled for model "${route.publicModel}"`),
        { statusCode: 400, code: "unsupported_effort" }
      );
    }
    return { effort: null, effortParam: "none", supportedEfforts: [] };
  }

  const candidate =
    explicitCandidate ??
    route.routeEffort ??
    route.upstream.defaultEffort ??
    config.defaultEffort ??
    "auto";

  if (candidate === "off") {
    return { effort: null, effortParam, supportedEfforts };
  }

  if (candidate === "auto") {
    if (supportedEfforts.length > 0) {
      const picked = EFFORT_AUTO_PREFERENCE.find((lvl) => supportedEfforts.includes(lvl)) || "xhigh";
      return { effort: picked, effortParam, supportedEfforts };
    }
    return { effort: "xhigh", effortParam, supportedEfforts };
  }

  if (supportedEfforts.length > 0 && !supportedEfforts.includes(candidate)) {
    throw Object.assign(
      new Error(
        `Effort "${candidate}" is not supported for model "${route.publicModel}". Supported: ${supportedEfforts.join(", ")}`
      ),
      { statusCode: 400, code: "unsupported_effort" }
    );
  }

  return { effort: candidate, effortParam, supportedEfforts };
}
