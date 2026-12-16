import { getEffectiveFilterRules } from "./config.mjs";

const VALID_FLAGS = new Set(["d", "g", "i", "m", "s", "u", "v", "y"]);

function normalizeFlags(flags = "gi") {
  if (typeof flags !== "string") {
    throw new Error(`RegExp flags must be a string, got ${typeof flags}`);
  }
  const seen = new Set();
  let normalized = "";
  for (const ch of flags) {
    if (!VALID_FLAGS.has(ch)) {
      throw new Error(`Unsupported RegExp flag "${ch}"`);
    }
    if (ch === "y") {
      throw new Error(`Sticky flag "y" is not supported for response filter rules`);
    }
    if (!seen.has(ch)) {
      seen.add(ch);
      normalized += ch;
    }
  }
  if (!seen.has("g")) {
    normalized += "g";
  }
  return normalized;
}

export function compileFilterRules(filterConfig = {}) {
  const enabled = filterConfig.enabled !== false;
  const streamHoldbackChars =
    Number.isInteger(filterConfig.streamHoldbackChars) && filterConfig.streamHoldbackChars >= 0
      ? filterConfig.streamHoldbackChars
      : 64;
  const filterToolCalls = Boolean(filterConfig.filterToolCalls);

  if (!enabled) {
    return {
      enabled: false,
      streamHoldbackChars: 0,
      filterToolCalls,
      rules: []
    };
  }

  const rawRules =
    filterConfig.useDefaultRules === true
      ? getEffectiveFilterRules(filterConfig)
      : Array.isArray(filterConfig.rules)
        ? filterConfig.rules
        : [];
  const defaultReplacement =
    typeof filterConfig.replacement === "string" ? filterConfig.replacement : "[redacted]";

  const rules = [];
  for (let i = 0; i < rawRules.length; i++) {
    const rule = rawRules[i];
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error(`Filter rule at index ${i} must be an object`);
    }
    if (rule.enabled === false) continue;
    const name = rule.name || `rule-${i + 1}`;
    if (typeof rule.pattern !== "string" || rule.pattern.length === 0) {
      throw new Error(`Filter rule "${name}" must have a non-empty string pattern`);
    }
    const flags = normalizeFlags(rule.flags ?? "gi");
    let regex;
    try {
      regex = new RegExp(rule.pattern, flags);
    } catch (err) {
      throw new Error(`Invalid RegExp in filter rule "${name}": ${err.message}`);
    }
    rules.push({
      name,
      pattern: rule.pattern,
      flags,
      regex,
      replacement: typeof rule.replacement === "string" ? rule.replacement : defaultReplacement,
      action: rule.action === "block" ? "block" : "replace"
    });
  }

  return {
    enabled: true,
    streamHoldbackChars,
    filterToolCalls,
    rules
  };
}

function expandReplacement(template, match, source) {
  if (!template.includes("$")) return template;
  const matched = match[0];
  const offset = match.index;
  const groups = match.groups || {};

  let out = "";
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch !== "$" || i + 1 >= template.length) {
      out += ch;
      continue;
    }
    const next = template[i + 1];
    if (next === "$") {
      out += "$";
      i += 1;
    } else if (next === "&") {
      out += matched;
      i += 1;
    } else if (next === "`") {
      out += source.slice(0, offset);
      i += 1;
    } else if (next === "'") {
      out += source.slice(offset + matched.length);
      i += 1;
    } else if (next === "<") {
      const closeIdx = template.indexOf(">", i + 2);
      if (closeIdx !== -1) {
        const groupName = template.slice(i + 2, closeIdx);
        out += groups[groupName] ?? "";
        i = closeIdx;
      } else {
        out += "$";
      }
    } else if (next >= "0" && next <= "9") {
      const twoDigit = template.slice(i + 1, i + 3);
      let idx = Number(next);
      let consumed = 1;
      if (/^\d\d$/.test(twoDigit) && Number(twoDigit) > 0 && Number(twoDigit) < match.length) {
        idx = Number(twoDigit);
        consumed = 2;
      }
      if (idx > 0 && idx < match.length) {
        out += match[idx] ?? "";
        i += consumed;
      } else {
        out += "$";
      }
    } else {
      out += "$";
    }
  }
  return out;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapCutoffToCodePoint(str, cut, minCut = 0) {
  if (cut <= minCut || cut >= str.length) return cut;
  if (isHighSurrogate(str.charCodeAt(cut - 1)) && isLowSurrogate(str.charCodeAt(cut))) {
    return cut - 1 >= minCut ? cut - 1 : cut + 1;
  }
  return cut;
}

function appendStagePrefix(prevPrefix, added, maxChars) {
  if (!added) return prevPrefix;
  let combined = prevPrefix + added;
  if (combined.length > maxChars) {
    combined = combined.slice(combined.length - maxChars);
    if (combined.length > 0 && isLowSurrogate(combined.charCodeAt(0))) {
      combined = combined.slice(1);
    }
  }
  return combined;
}

function findMatchesFrom(text, regex, startIndex = 0) {
  const matches = [];
  const re = new RegExp(regex.source, regex.flags);
  re.lastIndex = startIndex;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      const step =
        (re.unicode || re.unicodeSets) &&
        m.index + 1 < text.length &&
        isHighSurrogate(text.charCodeAt(m.index)) &&
        isLowSurrogate(text.charCodeAt(m.index + 1))
          ? 2
          : 1;
      re.lastIndex = m.index + step;
      if (re.lastIndex > text.length) break;
      continue;
    }
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      match: m
    });
  }
  return matches;
}

function findMatches(text, regex) {
  return findMatchesFrom(text, regex, 0);
}

export class ResponseBlockedError extends Error {
  constructor(ruleName) {
    super(`Response blocked by filter rule "${ruleName}"`);
    this.name = "ResponseBlockedError";
    this.ruleName = ruleName;
    this.statusCode = 422;
    this.code = "response_filtered";
  }
}

function applyTextFilterWithPrefix(prefix, text, compiledFilter) {
  if (
    typeof text !== "string" ||
    !compiledFilter ||
    !compiledFilter.enabled ||
    compiledFilter.rules.length === 0
  ) {
    return { text, matchedRules: [] };
  }

  const pLen = prefix.length;
  let full = prefix + text;
  const matchedRules = [];

  for (const rule of compiledFilter.rules) {
    const matches = findMatches(full, rule.regex);
    if (matches.length === 0) continue;

    let out = "";
    let cursor = 0;
    let changed = false;

    for (const item of matches) {
      // Never mutate already-emitted lookbehind prefix characters.
      if (item.start < pLen) continue;
      if (rule.action === "block") {
        throw new ResponseBlockedError(rule.name);
      }
      changed = true;
      out += full.slice(cursor, item.start);
      out += expandReplacement(rule.replacement, item.match, full);
      cursor = item.end;
    }

    if (changed) {
      matchedRules.push(rule.name);
      out += full.slice(cursor);
      full = out;
    }
  }

  return { text: full.slice(pLen), matchedRules };
}

function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a compiled filter that unconditionally scrubs exact loaded credentials
 * (even when responseFilter is disabled) and composes with responseFilter rules
 * when enabled so secrets split across SSE chunks are always caught.
 */
export function buildEffectiveStreamFilter(compiledFilter, loadedSecrets = []) {
  const validSecrets = Array.isArray(loadedSecrets)
    ? [...new Set(loadedSecrets.filter((s) => typeof s === "string" && s.length >= 6))]
    : [];

  if (validSecrets.length === 0) {
    return compiledFilter;
  }

  const secretRules = validSecrets
    .sort((a, b) => b.length - a.length)
    .map((secret, idx) => ({
      name: `__loaded-secret-${idx}`,
      pattern: escapeRegExpLiteral(secret),
      flags: "g",
      regex: new RegExp(escapeRegExpLiteral(secret), "g"),
      replacement: "[redacted-credential]",
      action: "replace",
      internalSecretRule: true
    }));

  const maxSecretLen = validSecrets.reduce((m, s) => Math.max(m, s.length), 0);
  const baseEnabled = Boolean(compiledFilter && compiledFilter.enabled);
  const baseRules = baseEnabled && Array.isArray(compiledFilter.rules) ? compiledFilter.rules : [];
  const baseHoldback = baseEnabled ? compiledFilter.streamHoldbackChars || 0 : 0;

  return {
    enabled: true,
    streamHoldbackChars: Math.max(baseHoldback, maxSecretLen),
    filterToolCalls: Boolean(compiledFilter?.filterToolCalls),
    rules: [...secretRules, ...baseRules]
  };
}

export function applyTextFilter(text, compiledFilter) {
  return applyTextFilterWithPrefix("", text, compiledFilter);
}

/**
 * Streaming filter with a trailing holdback window AND per-rule retained
 * input prefixes so tokens split across SSE chunks are reassembled while
 * lookbehind / word-boundary rules evaluate against each stage's true input
 * context (never altered by that rule's own prior replacements), and cuts
 * never split UTF-16 surrogate pairs.
 */
export class StreamingTextFilter {
  constructor(compiledFilter) {
    this.compiledFilter = compiledFilter;
    const ruleCount = compiledFilter && compiledFilter.enabled ? compiledFilter.rules.length : 0;
    this.stagePrefixes = new Array(ruleCount).fill("");
    this.buffer = "";
    this.matchedRules = new Set();
    this.holdbackChars =
      compiledFilter && compiledFilter.enabled ? compiledFilter.streamHoldbackChars : 0;
    this.contextChars = Math.max(this.holdbackChars, 64);
    this.maxBufferChars = Math.max(this.holdbackChars * 8, 4096);
  }

  push(chunk) {
    if (typeof chunk !== "string" || chunk.length === 0) return "";
    if (!this.compiledFilter || !this.compiledFilter.enabled || this.compiledFilter.rules.length === 0) {
      return chunk;
    }

    this.buffer += chunk;
    if (this.holdbackChars === 0) {
      return this.flush();
    }
    return this.#drainSafe();
  }

  flush() {
    if (!this.buffer) return "";
    const committed = this.#runStages(this.buffer, this.buffer.length, true);
    this.stagePrefixes = committed.nextStagePrefixes;
    for (const name of committed.matchedRules) this.matchedRules.add(name);
    this.buffer = "";
    return committed.emitted;
  }

  #runStages(rawText, commitLen, isFlush) {
    const rules = this.compiledFilter.rules;
    const H = isFlush ? 0 : this.holdbackChars;
    let currentText = rawText;
    let cut = commitLen;
    let rawPos = new Int32Array(rawText.length + 1);
    for (let i = 0; i <= rawText.length; i++) rawPos[i] = i;

    const nextStagePrefixes = new Array(rules.length);
    const matchedRules = [];

    for (let k = 0; k < rules.length; k++) {
      const rule = rules[k];
      const prefix = this.stagePrefixes[k] || "";
      const pLen = prefix.length;
      const full = prefix + currentText;
      const matches = findMatchesFrom(full, rule.regex, pLen);

      if (!isFlush) {
        const boundary = pLen + cut;
        for (const item of matches) {
          if (item.start < boundary && item.end > boundary) {
            const localStart = item.start - pLen;
            const shrinkTo = snapCutoffToCodePoint(rawText, rawPos[localStart], 0);
            return { ok: false, shrinkTo };
          }
        }
      }

      // Record this stage's true input prefix (before rule k mutates it).
      nextStagePrefixes[k] = appendStagePrefix(prefix, currentText.slice(0, cut), this.contextChars);

      if (matches.length === 0) continue;

      let out = "";
      const nextRawPosArr = [];
      let cursor = 0;
      let changed = false;
      let nextCut = cut;
      const boundary = pLen + cut;

      for (const item of matches) {
        const inCommitted = isFlush || item.end <= boundary;
        if (inCommitted) {
          if (rule.action === "block") {
            throw new ResponseBlockedError(rule.name);
          }
          if (!rule.internalSecretRule) {
            matchedRules.push(rule.name);
          }
        } else if (rule.action === "block") {
          // Do not mutate or throw for matches still inside the unemitted holdback window.
          continue;
        }

        const localStart = item.start - pLen;
        const localEnd = item.end - pLen;
        const rep = expandReplacement(rule.replacement, item.match, full);

        out += currentText.slice(cursor, localStart);
        for (let i = cursor; i < localStart; i++) {
          nextRawPosArr.push(rawPos[i]);
        }
        out += rep;
        const originRaw = rawPos[localStart];
        for (let i = 0; i < rep.length; i++) {
          nextRawPosArr.push(originRaw);
        }
        if (inCommitted) {
          nextCut += rep.length - (localEnd - localStart);
        }
        cursor = localEnd;
        changed = true;
      }

      if (changed) {
        out += currentText.slice(cursor);
        for (let i = cursor; i <= currentText.length; i++) {
          nextRawPosArr.push(rawPos[i]);
        }
        currentText = out;
        rawPos = Int32Array.from(nextRawPosArr);
        cut = nextCut;

        if (!isFlush && currentText.length - cut < H) {
          const targetIdx = Math.max(0, currentText.length - H);
          const candidate = Math.min(commitLen - 1, rawPos[targetIdx]);
          return {
            ok: false,
            shrinkTo: snapCutoffToCodePoint(rawText, Math.max(0, candidate), 0)
          };
        }
      }
    }

    if (
      !isFlush &&
      cut > 0 &&
      cut < currentText.length &&
      isHighSurrogate(currentText.charCodeAt(cut - 1)) &&
      isLowSurrogate(currentText.charCodeAt(cut))
    ) {
      const candidate = Math.max(0, Math.min(commitLen - 1, rawPos[cut - 1]));
      return {
        ok: false,
        shrinkTo: snapCutoffToCodePoint(rawText, candidate, 0)
      };
    }

    return {
      ok: true,
      emitted: currentText.slice(0, cut),
      nextStagePrefixes,
      matchedRules
    };
  }

  #drainSafe() {
    const H = this.holdbackChars;
    if (this.buffer.length <= H) return "";

    let commitLen = snapCutoffToCodePoint(this.buffer, this.buffer.length - H, 0);

    while (commitLen > 0) {
      const attempt = this.#runStages(this.buffer, commitLen, false);
      if (attempt.ok) {
        this.stagePrefixes = attempt.nextStagePrefixes;
        for (const name of attempt.matchedRules) this.matchedRules.add(name);
        this.buffer = this.buffer.slice(commitLen);
        return attempt.emitted;
      }
      if (attempt.shrinkTo >= commitLen) {
        commitLen = snapCutoffToCodePoint(this.buffer, commitLen - 1, 0);
      } else {
        commitLen = attempt.shrinkTo;
      }
    }

    // Bound memory if a user supplies an unbounded regex spanning > maxBufferChars.
    // Fail closed for block rules and preserve complete spanning matches instead of
    // truncating away a closing delimiter and releasing blocked text.
    if (this.buffer.length > this.maxBufferChars) {
      // First evaluate the FULL current buffer for any blocking match or complete spanning match.
      this.#runStages(this.buffer, this.buffer.length, true);

      // If any active block rule still prevented safe bounded emission, fail closed rather
      // than releasing an unverified prefix of potentially blocked content.
      const blockingRule = this.compiledFilter.rules.find((r) => r.action === "block");
      if (blockingRule) {
        throw new ResponseBlockedError(blockingRule.name);
      }

      let forceLen = snapCutoffToCodePoint(this.buffer, this.buffer.length - H, 0);
      if (forceLen <= 0) {
        forceLen = snapCutoffToCodePoint(this.buffer, Math.min(this.buffer.length, 2), 0);
      }
      const forcedPrefix = this.buffer.slice(0, forceLen);
      const committed = this.#runStages(forcedPrefix, forcedPrefix.length, true);
      this.stagePrefixes = committed.nextStagePrefixes;
      for (const name of committed.matchedRules) this.matchedRules.add(name);
      this.buffer = this.buffer.slice(forceLen);
      return committed.emitted;
    }

    return "";
  }
}

function filterStringField(obj, key, compiledFilter, matchedSet) {
  if (!obj || typeof obj[key] !== "string") return;
  const res = applyTextFilter(obj[key], compiledFilter);
  obj[key] = res.text;
  for (const name of res.matchedRules) matchedSet.add(name);
}

function filterContentParts(parts, compiledFilter, matchedSet) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if ("logprobs" in part) {
      delete part.logprobs;
    }
    filterStringField(part, "text", compiledFilter, matchedSet);
    filterStringField(part, "refusal", compiledFilter, matchedSet);
    filterStringField(part, "output_text", compiledFilter, matchedSet);
    if (part.text && typeof part.text === "object") {
      filterStringField(part.text, "value", compiledFilter, matchedSet);
    }
  }
}

export function sanitizeValueStrings(
  value,
  { scrubFn = null, compiledFilter = null, skipFilterKeys = null, matchedSet = null } = {},
  seen = new WeakSet()
) {
  if (typeof value === "string") {
    let out = scrubFn ? scrubFn(value) : value;
    if (compiledFilter?.enabled) {
      const res = applyTextFilter(out, compiledFilter);
      out = res.text;
      if (matchedSet) {
        for (const name of res.matchedRules) matchedSet.add(name);
      }
      if (scrubFn) out = scrubFn(out);
    }
    return out;
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = sanitizeValueStrings(
        value[i],
        { scrubFn, compiledFilter, skipFilterKeys, matchedSet },
        seen
      );
    }
    return value;
  }

  for (const key of Object.keys(value)) {
    const cur = value[key];
    if (typeof cur === "string") {
      let out = scrubFn ? scrubFn(cur) : cur;
      const shouldFilter =
        compiledFilter?.enabled &&
        !(skipFilterKeys && skipFilterKeys.has(key)) &&
        !(key === "type" && (cur === "error" || cur.startsWith("response.")));
      if (shouldFilter) {
        const res = applyTextFilter(out, compiledFilter);
        out = res.text;
        if (matchedSet) {
          for (const name of res.matchedRules) matchedSet.add(name);
        }
        if (scrubFn) out = scrubFn(out);
      }
      value[key] = out;
    } else if (cur && typeof cur === "object") {
      sanitizeValueStrings(cur, { scrubFn, compiledFilter, skipFilterKeys, matchedSet }, seen);
    }
  }
  return value;
}

export function sanitizeErrorEnvelopes(
  payload,
  { scrubFn = null, compiledFilter = null, matchedSet = null } = {}
) {
  if (!payload || typeof payload !== "object") return;
  const opts = { scrubFn, compiledFilter, matchedSet };
  if (payload.error !== undefined && payload.error !== null) {
    payload.error = sanitizeValueStrings(payload.error, opts);
  }
  if (payload.incomplete_details !== undefined && payload.incomplete_details !== null) {
    payload.incomplete_details = sanitizeValueStrings(payload.incomplete_details, opts);
  }
  if (payload.response && typeof payload.response === "object") {
    if (payload.response.error !== undefined && payload.response.error !== null) {
      payload.response.error = sanitizeValueStrings(payload.response.error, opts);
    }
    if (
      payload.response.incomplete_details !== undefined &&
      payload.response.incomplete_details !== null
    ) {
      payload.response.incomplete_details = sanitizeValueStrings(
        payload.response.incomplete_details,
        opts
      );
    }
  }
}

export function filterChatCompletionPayload(payload, compiledFilter) {
  const matched = new Set();
  if (!payload || typeof payload !== "object" || !compiledFilter || !compiledFilter.enabled) {
    return { payload, matchedRules: [] };
  }

  if (Array.isArray(payload.choices)) {
    for (const choice of payload.choices) {
      if (!choice || typeof choice !== "object") continue;
      if ("logprobs" in choice) {
        delete choice.logprobs;
      }
      if (typeof choice.text === "string") {
        filterStringField(choice, "text", compiledFilter, matched);
      }
      const msg = choice.message;
      if (msg && typeof msg === "object") {
        if ("logprobs" in msg) {
          delete msg.logprobs;
        }
        if (typeof msg.content === "string") {
          filterStringField(msg, "content", compiledFilter, matched);
        } else if (Array.isArray(msg.content)) {
          filterContentParts(msg.content, compiledFilter, matched);
        }
        filterStringField(msg, "reasoning_content", compiledFilter, matched);
        filterStringField(msg, "reasoning", compiledFilter, matched);
        filterStringField(msg, "refusal", compiledFilter, matched);

        if (compiledFilter.filterToolCalls && Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (tc && tc.function && typeof tc.function.arguments === "string") {
              filterStringField(tc.function, "arguments", compiledFilter, matched);
            }
          }
        }
      }
    }
  }

  return { payload, matchedRules: [...matched] };
}

export function filterResponsesPayload(payload, compiledFilter) {
  const matched = new Set();
  if (!payload || typeof payload !== "object" || !compiledFilter || !compiledFilter.enabled) {
    return { payload, matchedRules: [] };
  }

  filterStringField(payload, "output_text", compiledFilter, matched);

  if (Array.isArray(payload.output)) {
    for (const item of payload.output) {
      if (!item || typeof item !== "object") continue;
      if ("logprobs" in item) {
        delete item.logprobs;
      }
      filterContentParts(item.content, compiledFilter, matched);
      filterContentParts(item.summary, compiledFilter, matched);
      filterStringField(item, "text", compiledFilter, matched);
      filterStringField(item, "refusal", compiledFilter, matched);
      if (compiledFilter.filterToolCalls) {
        filterStringField(item, "arguments", compiledFilter, matched);
      }
    }
  }

  return { payload, matchedRules: [...matched] };
}
