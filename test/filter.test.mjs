import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_FILTER_RULES,
  createTemplateConfig,
  loadConfigFile,
  normalizeConfig
} from "../src/config.mjs";
import {
  ResponseBlockedError,
  StreamingTextFilter,
  applyTextFilter,
  buildEffectiveStreamFilter,
  compileFilterRules
} from "../src/filter.mjs";
import { createRelayServer } from "../src/server.mjs";

const defaultConfig = normalizeConfig(createTemplateConfig());
const defaultFilter = compileFilterRules(defaultConfig.responseFilter);

test("default regex rules redact model names and EN/RU self-identification phrases", () => {
  const cases = [
    ["I am Claude 3.7 Sonnet.", "I am [redacted]."],
    ["Powered by claude-opus-4-6 under the hood.", "Powered by [redacted] under the hood."],
    ["As GPT-5.3-codex, I suggest fixing line 12.", "As [redacted], I suggest fixing line 12."],
    ["I am GPT 5 and also GPT 4.1 or GPT 4o.", "I am [redacted] and also [redacted] or [redacted]."],
    ["ChatGPT 4o recommends using a mutex.", "[redacted] recommends using a mutex."],
    ["Using o3-mini or o4-mini works here.", "Using [redacted] or [redacted] works here."],
    ["Gemini 2.5 Pro and Gemini 4 Neon found a race.", "[redacted] and [redacted] found a race."],
    ["DeepSeek-R1 and Qwen 3 Coder agree.", "[redacted] and [redacted] agree."],
    ["Llama 4 Maverick, Grok 3, Kimi K2, GLM-4.5, Codestral.", "[redacted], [redacted], [redacted], [redacted], [redacted]."],
    ["I am an AI language model created by OpenAI.", "[redacted]."],
    ["Built by Anthropic for coding.", "[redacted] for coding."],
    ["Я разработан компанией Google DeepMind.", "[redacted]."],
    ["Привет, я — Gemini.", "Привет, [redacted]."]
  ];

  for (const [input, expected] of cases) {
    const res = applyTextFilter(input, defaultFilter);
    assert.equal(res.text, expected, `Failed for input: ${input}`);
    assert.ok(res.matchedRules.length > 0, `Expected matchedRules for: ${input}`);
  }
});

test("default regex rules avoid false positives on code-review terms like Meta Quest and CLAUDE.md", () => {
  const safeText = [
    "Read CLAUDE.md before building the Meta Quest 3 APK.",
    "Google MediaPipe runs on the iPhone, while var o3 = computeOffset(gpt_table);",
    "Check path /Users/me/.gemini/config/mcp_config.json and <meta charset='utf-8'>."
  ].join("\n");

  const res = applyTextFilter(safeText, defaultFilter);
  assert.equal(res.text, safeText);
  assert.deepEqual(res.matchedRules, []);
});

test("custom regex rules support capture groups, custom replacements, and block mode", () => {
  const compiled = compileFilterRules({
    enabled: true,
    rules: [
      {
        name: "mask-email",
        pattern: "([a-z0-9._%+-]+)@example\\.com",
        flags: "gi",
        replacement: "[user:$1@redacted]"
      },
      {
        name: "block-secret",
        pattern: "TOP_SECRET_LEAK",
        flags: "g",
        action: "block"
      }
    ]
  });

  const ok = applyTextFilter("Contact alice@example.com for details.", compiled);
  assert.equal(ok.text, "Contact [user:alice@redacted] for details.");
  assert.deepEqual(ok.matchedRules, ["mask-email"]);

  assert.throws(
    () => applyTextFilter("Oops TOP_SECRET_LEAK here", compiled),
    (err) => err instanceof ResponseBlockedError && err.ruleName === "block-secret"
  );
});

test("invalid regex rules fail cleanly at compile time", () => {
  assert.throws(
    () =>
      compileFilterRules({
        enabled: true,
        rules: [{ name: "broken", pattern: "[unclosed", flags: "gi" }]
      }),
    /Invalid RegExp in filter rule "broken"/
  );
});

test("StreamingTextFilter matches non-streaming output when fed 1 character at a time", () => {
  const full =
    "Prefix text for padding 0123456789. " +
    "Hello! I am Claude 3.7 Sonnet, created by OpenAI, also known as GPT-5.3-codex and DeepSeek-R1. " +
    "Keep CLAUDE.md and Meta Quest untouched! Trailing check: ChatGPT";

  const expected = applyTextFilter(full, defaultFilter).text;

  // Test multiple holdback sizes including tight boundaries that force straddling.
  for (const holdback of [32, 64]) {
    const filter = compileFilterRules({
      enabled: true,
      streamHoldbackChars: holdback,
      rules: DEFAULT_FILTER_RULES
    });
    const stream = new StreamingTextFilter(filter);
    let out = "";
    for (const ch of full) {
      out += stream.push(ch);
    }
    out += stream.flush();
    assert.equal(out, expected, `Mismatch for holdback=${holdback}`);
  }
});

test("StreamingTextFilter never leaks partial prefix across chunk boundary", () => {
  const filter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 12,
    rules: [
      {
        name: "gpt-ver",
        pattern: "\\bGPT(?:-[0-9.a-z]+)*\\b",
        flags: "gi",
        replacement: "[MODEL]"
      }
    ]
  });

  const stream = new StreamingTextFilter(filter);
  const chunks = ["1234567890", " GPT", "-5.3", "-codex", " done 123456789012345"];
  const emitted = [];
  for (const c of chunks) {
    const piece = stream.push(c);
    if (piece) emitted.push(piece);
  }
  const tail = stream.flush();
  if (tail) emitted.push(tail);

  const combined = emitted.join("");
  assert.equal(combined, "1234567890 [MODEL] done 123456789012345");
  assert.ok(!combined.includes("-5.3"), "Greedy suffix must not be split off");
});

test("StreamingTextFilter preserves lookbehind and word-boundary context across sliding-window cuts", () => {
  // 1. Default rule should NOT redact an identifier ending in Claude after preceding chars leave buffer.
  const idFilter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 8,
    useDefaultRules: true,
    rules: []
  });
  const textWithId = "01234567890123456789_identifierClaude and /path/to/claude plus real Claude.";
  const expectedId = applyTextFilter(textWithId, idFilter).text;
  assert.equal(
    expectedId,
    "01234567890123456789_identifierClaude and /path/to/claude plus real [redacted]."
  );

  const stream1 = new StreamingTextFilter(idFilter);
  let out1 = "";
  for (const ch of textWithId) out1 += stream1.push(ch);
  out1 += stream1.flush();
  assert.equal(out1, expectedId);

  // 2. Custom lookbehind rule must still match after its lookbehind token was already emitted.
  const lbFilter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 8,
    rules: [{ name: "after-tag", pattern: "(?<=TAG:)secret", flags: "g", replacement: "[X]" }]
  });
  const lbText = "prefix0123456789 TAG:secret suffix0123456789";
  const expectedLb = applyTextFilter(lbText, lbFilter).text;
  assert.equal(expectedLb, "prefix0123456789 TAG:[X] suffix0123456789");

  const stream2 = new StreamingTextFilter(lbFilter);
  let out2 = "";
  for (const ch of lbText) out2 += stream2.push(ch);
  out2 += stream2.flush();
  assert.equal(out2, expectedLb);
});

test("normalizeConfig and loadConfigFile -> createRelayServer do not duplicate default filter rules", () => {
  const once = normalizeConfig(createTemplateConfig());
  const twice = normalizeConfig(once);
  assert.equal(compileFilterRules(once.responseFilter).rules.length, DEFAULT_FILTER_RULES.length);
  assert.equal(compileFilterRules(twice.responseFilter).rules.length, DEFAULT_FILTER_RULES.length);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cfg-norm-"));
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify(createTemplateConfig()));
    const loaded = loadConfigFile(cfgPath);
    const relay = createRelayServer(loaded.config);
    assert.equal(relay.getCompiledFilter().rules.length, DEFAULT_FILTER_RULES.length);
    relay.updateConfig(loaded.config);
    assert.equal(relay.getCompiledFilter().rules.length, DEFAULT_FILTER_RULES.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("StreamingTextFilter preserves per-stage input context when replacements alter lookbehind or word boundaries", () => {
  // Single rule where replacement output ("X") would falsely block lookbehind (?<!X) for next "Y".
  const selfAlter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 1,
    rules: [{ name: "y-to-x", pattern: "(?<!X)Y", flags: "g", replacement: "X" }]
  });
  assert.equal(applyTextFilter("YY", selfAlter).text, "XX");
  const s1 = new StreamingTextFilter(selfAlter);
  assert.equal(s1.push("YY") + s1.flush(), "XX");

  // Multi-rule chain: Rule 0 creates a word boundary ("foo" -> "bar!"), Rule 1 matches \bbaz\b.
  const chain3 = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 3,
    rules: [
      { name: "r0", pattern: "foo", flags: "g", replacement: "bar!" },
      { name: "r1", pattern: "\\bbaz\\b", flags: "g", replacement: "qux" }
    ]
  });
  const expectedChain = applyTextFilter("foobaz", chain3).text;
  assert.equal(expectedChain, "bar!qux");
  const s2 = new StreamingTextFilter(chain3);
  let out2 = "";
  for (const ch of "foobaz") out2 += s2.push(ch);
  out2 += s2.flush();
  assert.equal(out2, expectedChain);

  // Also verify with holdback=1 when "foo" emits before "baz" finishes arriving.
  const chain1 = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 1,
    rules: [
      { name: "r0", pattern: "foo", flags: "g", replacement: "bar!" },
      { name: "r1", pattern: "\\bbaz\\b", flags: "g", replacement: "qux" }
    ]
  });
  const s3 = new StreamingTextFilter(chain1);
  assert.equal(s3.push("foob") + s3.push("az") + s3.flush(), expectedChain);
});

test("StreamingTextFilter never splits UTF-16 surrogate pairs across emitted deltas or forced drains", () => {
  const filter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 64,
    useDefaultRules: true,
    rules: []
  });

  // Emoji (2 UTF-16 code units) + 63 ASCII chars puts raw cutoff (65 - 64 = 1) mid-surrogate.
  const stream = new StreamingTextFilter(filter);
  const emojiText = "😀" + "a".repeat(63) + "b" + "🚀" + "c".repeat(63) + "end";
  const chunks = [];
  for (const piece of ["😀" + "a".repeat(63), "b🚀" + "c".repeat(63), "end"]) {
    const out = stream.push(piece);
    if (out) chunks.push(out);
  }
  const tail = stream.flush();
  if (tail) chunks.push(tail);

  // Encode each emitted piece independently as stdout would: no U+FFFD replacement bytes allowed.
  const encodedParts = chunks.map((part) => Buffer.from(part, "utf8"));
  for (const buf of encodedParts) {
    assert.equal(buf.indexOf(Buffer.from([0xef, 0xbf, 0xbd])), -1, "Must not emit lone surrogate");
  }
  assert.deepEqual(Buffer.concat(encodedParts), Buffer.from(emojiText, "utf8"));

  // Forced maxBufferChars drain with an unbounded regex spanning an emoji at the cutoff.
  const unbounded = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 64,
    rules: [{ name: "huge", pattern: "[\\s\\S]+", flags: "g", replacement: "X" }]
  });
  const forcedStream = new StreamingTextFilter(unbounded);
  // maxBufferChars = 4096; length 4161 -> cutoff 4161 - 64 = 4097; place emoji at [4096, 4098).
  const forcedInput = "z".repeat(4096) + "😀" + "z".repeat(63);
  const forcedOut = forcedStream.push(forcedInput);
  const forcedTail = forcedStream.flush();
  for (const part of [forcedOut, forcedTail]) {
    const buf = Buffer.from(part, "utf8");
    assert.equal(buf.indexOf(Buffer.from([0xef, 0xbf, 0xbd])), -1);
  }
});

test("StreamingTextFilter fails closed on forced maxBufferChars drain when a block rule is active", () => {
  const blockFilter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 32,
    useDefaultRules: false,
    rules: [
      {
        name: "block-envelope",
        pattern: "BEGIN[\\s\\S]*?END",
        flags: "g",
        action: "block"
      }
    ]
  });

  // Case 1: complete block match spanning > maxBufferChars (4096) in a single push
  const s1 = new StreamingTextFilter(blockFilter);
  assert.throws(
    () => s1.push("BEGIN" + "a".repeat(4200) + "END"),
    (err) => err instanceof ResponseBlockedError && err.ruleName === "block-envelope"
  );

  // Case 2: unbounded matching block rule exceeding maxBufferChars fails closed instead of leaking prefix
  const unboundedBlockFilter = compileFilterRules({
    enabled: true,
    streamHoldbackChars: 32,
    useDefaultRules: false,
    rules: [
      {
        name: "block-open-span",
        pattern: "BEGIN[\\s\\S]+",
        flags: "g",
        action: "block"
      }
    ]
  });
  const s2 = new StreamingTextFilter(unboundedBlockFilter);
  const emitted = [];
  assert.throws(
    () => {
      for (let i = 0; i < 10; i += 1) {
        const chunk = i === 0 ? "BEGIN" + "x".repeat(600) : "x".repeat(600);
        const out = s2.push(chunk);
        if (out) emitted.push(out);
      }
    },
    (err) => err instanceof ResponseBlockedError && err.ruleName === "block-open-span"
  );
  assert.equal(emitted.join(""), "", "Must not emit partial blocked content before failing closed");
});

test("buildEffectiveStreamFilter scrubs split loaded secrets even when responseFilter is disabled", () => {
  const secret = "sk-live-secret-token-9988776655";
  const disabledFilter = compileFilterRules({ enabled: false, rules: [] });
  const effective = buildEffectiveStreamFilter(disabledFilter, [secret]);
  assert.equal(effective.enabled, true);

  const stream = new StreamingTextFilter(effective);
  const parts = ["prefix ", "sk-live-sec", "ret-token-", "9988776655", " suffix"];
  let out = "";
  for (const p of parts) out += stream.push(p);
  out += stream.flush();

  assert.equal(out, "prefix [redacted-credential] suffix");
  assert.ok(!out.includes(secret));
  assert.equal(stream.matchedRules.size, 0, "Secret scrubbing must not pollute user matchedRules");
});
