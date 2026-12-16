import {
  ResponseBlockedError,
  StreamingTextFilter,
  applyTextFilter,
  buildEffectiveStreamFilter,
  filterResponsesPayload,
  sanitizeErrorEnvelopes,
  sanitizeValueStrings
} from "./filter.mjs";
import {
  anonymizeChatChunk,
  anonymizeResponsesEvent,
  generateSyntheticId,
  maskModelMetadata
} from "./prompt.mjs";
import { scrubObjectExactSecrets } from "./secrets.mjs";

const CHAT_DELTA_FIELDS = ["content", "reasoning_content", "reasoning", "refusal"];
const STRUCTURAL_FILTER_SKIP_KEYS = new Set([
  "object",
  "model",
  "status",
  "role",
  "call_id",
  "item_id",
  "response_id"
]);
const KNOWN_RESPONSES_EVENTS = new Set([
  "response.created",
  "response.in_progress",
  "response.completed",
  "response.incomplete",
  "response.failed",
  "response.queued",
  "response.output_item.added",
  "response.output_item.done",
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.delta",
  "response.output_text.done",
  "response.refusal.delta",
  "response.refusal.done",
  "response.reasoning_text.delta",
  "response.reasoning_text.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done",
  "response.function_call_arguments.delta",
  "response.function_call_arguments.done"
]);

export function serializeSseEvent(eventName, dataStr) {
  let out = "";
  if (eventName) {
    out += `event: ${eventName}\n`;
  }
  const lines = dataStr.split("\n");
  for (const line of lines) {
    out += `data: ${line}\n`;
  }
  out += "\n";
  return out;
}

export function parseSseBlock(rawBlock) {
  let eventName = null;
  const dataLines = [];
  const lines = rawBlock.split(/\r?\n/);

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return { eventName, data: dataLines.join("\n") };
}

export class ChatCompletionsSseRelay {
  constructor({
    compiledFilter,
    publicModel,
    maskResponseModel = true,
    sanitizeText = null,
    loadedSecrets = [],
    anonymizeConfig = null,
    syntheticId = null
  }) {
    this.compiledFilter = compiledFilter;
    this.loadedSecrets = Array.isArray(loadedSecrets) ? loadedSecrets : [];
    this.streamFilter = buildEffectiveStreamFilter(compiledFilter, this.loadedSecrets);
    this.publicModel = publicModel;
    this.maskResponseModel = maskResponseModel;
    this.sanitizeText = sanitizeText;
    this.anonymizeConfig = anonymizeConfig;
    const anonActive = Boolean(anonymizeConfig && anonymizeConfig.mode !== "off");
    this.syntheticId =
      syntheticId || (anonActive && anonymizeConfig.rewriteIds ? generateSyntheticId("chat") : null);
    this.filters = new Map();
    this.toolFilters = new Map();
    this.toolMeta = new Map();
    this.matchedRules = new Set();
    this.lastEnvelope = null;
    this.lastUsage = null;
    this.doneEmitted = false;
    this.sawTerminal = false;
  }

  #emitChunk(eventName, chunk) {
    const clean = anonymizeChatChunk(chunk, {
      publicModel: this.publicModel,
      maskResponseModel: this.maskResponseModel,
      anonymizeConfig: this.anonymizeConfig,
      syntheticId: this.syntheticId
    });
    scrubObjectExactSecrets(clean, this.loadedSecrets);
    return serializeSseEvent(eventName, JSON.stringify(clean));
  }

  #getFilter(choiceIndex, field) {
    const key = `${choiceIndex}:${field}`;
    let f = this.filters.get(key);
    if (!f) {
      f = new StreamingTextFilter(this.streamFilter);
      this.filters.set(key, f);
    }
    return f;
  }

  #getToolFilter(choiceIndex, toolIndex) {
    const key = `${choiceIndex}:${toolIndex}`;
    let f = this.toolFilters.get(key);
    if (!f) {
      f = new StreamingTextFilter(this.streamFilter);
      this.toolFilters.set(key, f);
    }
    return f;
  }

  #buildEnvelope(envelope) {
    const base = envelope || this.lastEnvelope || {
      id: "chatcmpl-relay",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000)
    };
    return maskModelMetadata(
      {
        id: base.id,
        object: base.object || "chat.completion.chunk",
        created: base.created,
        model: base.model || this.publicModel
      },
      this.publicModel,
      this.maskResponseModel
    );
  }

  #flushChoiceDelta(choiceIndex) {
    const delta = {};
    let hasContent = false;

    for (const field of CHAT_DELTA_FIELDS) {
      const key = `${choiceIndex}:${field}`;
      const f = this.filters.get(key);
      if (!f) continue;
      const tail = f.flush();
      for (const r of f.matchedRules) this.matchedRules.add(r);
      this.filters.delete(key);
      if (tail) {
        delta[field] = tail;
        hasContent = true;
      }
    }

    const flushedToolCalls = [];
    for (const key of [...this.toolFilters.keys()]) {
      const [cIdxStr, tIdxStr] = key.split(":");
      if (Number(cIdxStr) !== choiceIndex) continue;
      const f = this.toolFilters.get(key);
      const tail = f.flush();
      for (const r of f.matchedRules) this.matchedRules.add(r);
      this.toolFilters.delete(key);
      const meta = this.toolMeta.get(key);
      this.toolMeta.delete(key);
      if (tail) {
        flushedToolCalls.push({
          index: Number(tIdxStr),
          ...(meta?.id ? { id: meta.id } : {}),
          ...(meta?.type ? { type: meta.type } : {}),
          function: {
            arguments: tail
          }
        });
      }
    }
    if (flushedToolCalls.length > 0) {
      flushedToolCalls.sort((a, b) => a.index - b.index);
      delta.tool_calls = flushedToolCalls;
      hasContent = true;
    }

    return hasContent ? delta : null;
  }

  #flushChoice(choiceIndex, envelope) {
    const delta = this.#flushChoiceDelta(choiceIndex);
    if (!delta) return null;
    const base = this.#buildEnvelope(envelope);
    const chunk = {
      ...base,
      choices: [
        {
          index: choiceIndex,
          delta,
          finish_reason: null
        }
      ]
    };
    return this.#emitChunk(null, chunk);
  }

  #flushAll() {
    const indices = new Set();
    for (const key of this.filters.keys()) {
      indices.add(Number(key.split(":")[0]));
    }
    for (const key of this.toolFilters.keys()) {
      indices.add(Number(key.split(":")[0]));
    }
    const outputs = [];
    for (const idx of [...indices].sort((a, b) => a - b)) {
      const out = this.#flushChoice(idx, this.lastEnvelope);
      if (out) outputs.push(out);
    }
    return outputs;
  }

  processEvent(event) {
    if (!event) return [];
    if (event.data.trim() === "[DONE]") {
      this.doneEmitted = true;
      this.sawTerminal = true;
      return [...this.#flushAll(), serializeSseEvent(event.eventName, "[DONE]")];
    }

    let parsed;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      const cleaned = sanitizeValueStrings(event.data, {
        scrubFn: this.sanitizeText,
        compiledFilter: this.compiledFilter,
        matchedSet: this.matchedRules
      });
      return [serializeSseEvent(event.eventName, cleaned)];
    }

    maskModelMetadata(parsed, this.publicModel, this.maskResponseModel);
    if (parsed.usage && typeof parsed.usage === "object") {
      this.lastUsage = parsed.usage;
    }
    if (parsed.error) {
      this.sawTerminal = true;
    }

    if (parsed.id || parsed.object) {
      const useSyntheticId = Boolean(
        this.syntheticId && this.anonymizeConfig && this.anonymizeConfig.mode !== "off"
      );
      this.lastEnvelope = {
        id: useSyntheticId ? this.syntheticId : parsed.id,
        object: parsed.object,
        created: parsed.created,
        model: parsed.model
      };
    }

    if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
      sanitizeValueStrings(parsed, {
        scrubFn: this.sanitizeText,
        compiledFilter: this.compiledFilter,
        skipFilterKeys: STRUCTURAL_FILTER_SKIP_KEYS,
        matchedSet: this.matchedRules
      });
      return [this.#emitChunk(event.eventName, parsed)];
    }

    sanitizeErrorEnvelopes(parsed, {
      scrubFn: this.sanitizeText,
      compiledFilter: this.compiledFilter,
      matchedSet: this.matchedRules
    });

    const outputs = [];
    const preFinishChoices = [];
    let emitCurrent = Boolean(parsed.usage);

    for (const choice of parsed.choices) {
      if (!choice || typeof choice !== "object") continue;
      if (this.compiledFilter?.enabled && "logprobs" in choice) {
        delete choice.logprobs;
      }
      const idx = choice.index ?? 0;
      const delta = choice.delta;
      if (this.compiledFilter?.enabled && delta && typeof delta === "object" && "logprobs" in delta) {
        delete delta.logprobs;
      }
      const isFinishing = choice.finish_reason != null;
      const preDelta = {};
      let hasPreDelta = false;

      if (delta && typeof delta === "object") {
        if (
          this.anonymizeConfig &&
          this.anonymizeConfig.mode !== "off" &&
          this.anonymizeConfig.stripReasoning
        ) {
          delete delta.reasoning;
          delete delta.reasoning_content;
        }
        for (const field of CHAT_DELTA_FIELDS) {
          if (typeof delta[field] !== "string") continue;
          const filter = this.#getFilter(idx, field);
          const emitted = filter.push(delta[field]);
          for (const r of filter.matchedRules) this.matchedRules.add(r);
          if (isFinishing) {
            // Preserve exact order: emitted prefix + flushed tail before finish_reason.
            const tail = filter.flush();
            for (const r of filter.matchedRules) this.matchedRules.add(r);
            this.filters.delete(`${idx}:${field}`);
            const combined = (emitted || "") + (tail || "");
            if (combined) {
              preDelta[field] = combined;
              hasPreDelta = true;
            }
            delete delta[field];
          } else if (emitted) {
            delta[field] = emitted;
            emitCurrent = true;
          } else {
            delete delta[field];
          }
        }

        if (this.compiledFilter?.filterToolCalls && Array.isArray(delta.tool_calls)) {
          const outCalls = [];
          const preCalls = [];
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== "object") continue;
            const tIdx = tc.index ?? 0;
            const key = `${idx}:${tIdx}`;
            const prevMeta = this.toolMeta.get(key) || {};
            this.toolMeta.set(key, {
              id: tc.id || prevMeta.id,
              type: tc.type || prevMeta.type
            });

            if (tc.function && typeof tc.function.arguments === "string") {
              const tFilter = this.#getToolFilter(idx, tIdx);
              const emittedArgs = tFilter.push(tc.function.arguments);
              for (const r of tFilter.matchedRules) this.matchedRules.add(r);
              if (isFinishing) {
                const tailArgs = tFilter.flush();
                for (const r of tFilter.matchedRules) this.matchedRules.add(r);
                this.toolFilters.delete(key);
                this.toolMeta.delete(key);
                const combinedArgs = (emittedArgs || "") + (tailArgs || "");
                const cloned = {
                  ...tc,
                  function: { ...tc.function }
                };
                if (combinedArgs) {
                  cloned.function.arguments = combinedArgs;
                } else {
                  delete cloned.function.arguments;
                }
                if (
                  cloned.id ||
                  cloned.function.name ||
                  typeof cloned.function.arguments === "string"
                ) {
                  preCalls.push(cloned);
                }
              } else {
                const cloned = {
                  ...tc,
                  function: { ...tc.function }
                };
                if (emittedArgs) {
                  cloned.function.arguments = emittedArgs;
                  outCalls.push(cloned);
                } else {
                  delete cloned.function.arguments;
                  if (cloned.id || cloned.function.name || Object.keys(cloned.function).length > 0) {
                    outCalls.push(cloned);
                  }
                }
              }
            } else {
              if (isFinishing) {
                preCalls.push(tc);
              } else {
                outCalls.push(tc);
              }
            }
          }

          if (isFinishing) {
            if (preCalls.length > 0) {
              preDelta.tool_calls = preCalls;
              hasPreDelta = true;
            }
            delete delta.tool_calls;
          } else if (outCalls.length > 0) {
            delta.tool_calls = outCalls;
            emitCurrent = true;
          } else {
            delete delta.tool_calls;
          }
        }

        if (this.anonymizeConfig && this.anonymizeConfig.mode !== "off") {
          delete delta.reasoning_details;
          delete delta.annotations;
        }
        for (const key of Object.keys(delta)) {
          if (CHAT_DELTA_FIELDS.includes(key)) continue;
          if (isFinishing && key === "role") {
            preDelta.role = delta.role;
            hasPreDelta = true;
            delete delta.role;
          } else {
            emitCurrent = true;
          }
        }
      }

      if (isFinishing) {
        this.sawTerminal = true;
        // Flush any remaining held buffers for fields/tool_calls that did not appear in this chunk.
        const remaining = this.#flushChoiceDelta(idx);
        if (remaining) {
          for (const field of CHAT_DELTA_FIELDS) {
            if (remaining[field]) {
              preDelta[field] = (preDelta[field] || "") + remaining[field];
              hasPreDelta = true;
            }
          }
          if (remaining.tool_calls) {
            preDelta.tool_calls = [...(preDelta.tool_calls || []), ...remaining.tool_calls];
            hasPreDelta = true;
          }
        }
        if (hasPreDelta) {
          preFinishChoices.push({
            index: idx,
            delta: preDelta,
            finish_reason: null
          });
        }
        emitCurrent = true;
      }
    }

    if (preFinishChoices.length > 0) {
      const preChunk = {
        ...this.#buildEnvelope(parsed),
        choices: preFinishChoices
      };
      outputs.push(this.#emitChunk(event.eventName, preChunk));
    }

    if (emitCurrent) {
      outputs.push(this.#emitChunk(event.eventName, parsed));
    }
    return outputs;
  }

  finish() {
    return this.#flushAll();
  }
}

export class ResponsesSseRelay {
  constructor({
    compiledFilter,
    publicModel,
    maskResponseModel = true,
    sanitizeText = null,
    loadedSecrets = [],
    anonymizeConfig = null,
    mapResponseId = null
  }) {
    this.compiledFilter = compiledFilter;
    this.loadedSecrets = Array.isArray(loadedSecrets) ? loadedSecrets : [];
    this.streamFilter = buildEffectiveStreamFilter(compiledFilter, this.loadedSecrets);
    this.publicModel = publicModel;
    this.maskResponseModel = maskResponseModel;
    this.sanitizeText = sanitizeText;
    this.anonymizeConfig = anonymizeConfig;
    this.mapResponseId = mapResponseId;
    this.filters = new Map();
    this.lastDeltaMeta = new Map();
    this.matchedRules = new Set();
    this.nextSequenceNumber = null;
    this.lastUsage = null;
    this.sawTerminal = false;
  }

  #noteSequenceNumber(parsed) {
    if (this.nextSequenceNumber === null && typeof parsed?.sequence_number === "number") {
      this.nextSequenceNumber = parsed.sequence_number;
    }
  }

  #emit(eventName, payload) {
    let out = payload;
    if (out && typeof out === "object") {
      if (out.response?.usage && typeof out.response.usage === "object") {
        this.lastUsage = out.response.usage;
      } else if (out.usage && typeof out.usage === "object") {
        this.lastUsage = out.usage;
      }
      out = anonymizeResponsesEvent(out, {
        publicModel: this.publicModel,
        maskResponseModel: this.maskResponseModel,
        anonymizeConfig: this.anonymizeConfig,
        mapResponseId: this.mapResponseId
      });
      scrubObjectExactSecrets(out, this.loadedSecrets);
      if (this.nextSequenceNumber !== null) {
        out.sequence_number = this.nextSequenceNumber++;
      }
    }
    return serializeSseEvent(eventName, JSON.stringify(out));
  }

  #getFilter(key) {
    let f = this.filters.get(key);
    if (!f) {
      f = new StreamingTextFilter(this.streamFilter);
      this.filters.set(key, f);
    }
    return f;
  }

  #flushKey(key) {
    const f = this.filters.get(key);
    if (!f) return null;
    const tail = f.flush();
    for (const r of f.matchedRules) this.matchedRules.add(r);
    this.filters.delete(key);
    const meta = this.lastDeltaMeta.get(key);
    this.lastDeltaMeta.delete(key);
    if (!tail || !meta) return null;

    const payload = { ...meta.template, delta: tail };
    if (this.compiledFilter?.enabled && "logprobs" in payload) {
      delete payload.logprobs;
    }
    return this.#emit(meta.eventName, payload);
  }

  #flushAll() {
    const outputs = [];
    for (const key of [...this.filters.keys()]) {
      const out = this.#flushKey(key);
      if (out) outputs.push(out);
    }
    return outputs;
  }

  #handleDelta(event, parsed, key, type) {
    const filter = this.#getFilter(key);
    if (this.compiledFilter?.enabled && "logprobs" in parsed) {
      delete parsed.logprobs;
    }
    this.lastDeltaMeta.set(key, {
      eventName: event.eventName || type,
      template: { ...parsed }
    });
    const emitted = filter.push(parsed.delta);
    for (const r of filter.matchedRules) this.matchedRules.add(r);
    if (!emitted) return [];
    parsed.delta = emitted;
    return [this.#emit(event.eventName, parsed)];
  }

  #handleDone(event, parsed, key, fieldName) {
    const outputs = [];
    const flushed = this.#flushKey(key);
    if (flushed) outputs.push(flushed);
    if (this.compiledFilter?.enabled && "logprobs" in parsed) {
      delete parsed.logprobs;
    }
    if (typeof parsed[fieldName] === "string") {
      const res = applyTextFilter(parsed[fieldName], this.compiledFilter);
      parsed[fieldName] = res.text;
      for (const r of res.matchedRules) this.matchedRules.add(r);
    }
    outputs.push(this.#emit(event.eventName, parsed));
    return outputs;
  }

  processEvent(event) {
    if (!event) return [];
    if (event.data.trim() === "[DONE]") {
      this.sawTerminal = true;
      return [...this.#flushAll(), serializeSseEvent(event.eventName, "[DONE]")];
    }

    let parsed;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      const cleaned = sanitizeValueStrings(event.data, {
        scrubFn: this.sanitizeText,
        compiledFilter: this.compiledFilter,
        matchedSet: this.matchedRules
      });
      return [serializeSseEvent(event.eventName, cleaned)];
    }

    maskModelMetadata(parsed, this.publicModel, this.maskResponseModel);
    this.#noteSequenceNumber(parsed);

    const type = parsed.type || event.eventName || "";
    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed" ||
      type === "error"
    ) {
      this.sawTerminal = true;
    }

    if (this.compiledFilter?.enabled && "logprobs" in parsed) {
      delete parsed.logprobs;
    }

    const isKnownEvent = KNOWN_RESPONSES_EVENTS.has(type);
    if (isKnownEvent) {
      sanitizeErrorEnvelopes(parsed, {
        scrubFn: this.sanitizeText,
        compiledFilter: this.compiledFilter,
        matchedSet: this.matchedRules
      });
    }

    if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
      const key = `text:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDelta(event, parsed, key, type);
    }

    if (type === "response.refusal.delta" && typeof parsed.delta === "string") {
      const key = `refusal:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDelta(event, parsed, key, type);
    }

    if (type === "response.reasoning_text.delta" && typeof parsed.delta === "string") {
      const key = `reasoning:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDelta(event, parsed, key, type);
    }

    if (type === "response.reasoning_summary_text.delta" && typeof parsed.delta === "string") {
      const key = `summary:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.summary_index ?? 0}`;
      return this.#handleDelta(event, parsed, key, type);
    }

    if (
      this.compiledFilter?.filterToolCalls &&
      type === "response.function_call_arguments.delta" &&
      typeof parsed.delta === "string"
    ) {
      const key = `fnargs:${parsed.item_id ?? parsed.output_index ?? 0}`;
      return this.#handleDelta(event, parsed, key, type);
    }

    if (type === "response.output_text.done") {
      const key = `text:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDone(event, parsed, key, "text");
    }

    if (type === "response.refusal.done") {
      const key = `refusal:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDone(event, parsed, key, "refusal");
    }

    if (type === "response.reasoning_text.done") {
      const key = `reasoning:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.content_index ?? 0}`;
      return this.#handleDone(event, parsed, key, "text");
    }

    if (type === "response.reasoning_summary_text.done") {
      const key = `summary:${parsed.item_id ?? parsed.output_index ?? 0}:${parsed.summary_index ?? 0}`;
      return this.#handleDone(event, parsed, key, "text");
    }

    if (this.compiledFilter?.filterToolCalls && type === "response.function_call_arguments.done") {
      const key = `fnargs:${parsed.item_id ?? parsed.output_index ?? 0}`;
      return this.#handleDone(event, parsed, key, "arguments");
    }

    if (parsed.part && typeof parsed.part === "object") {
      if (this.compiledFilter?.enabled && "logprobs" in parsed.part) {
        delete parsed.part.logprobs;
      }
      for (const field of ["text", "refusal", "output_text"]) {
        if (typeof parsed.part[field] === "string") {
          const res = applyTextFilter(parsed.part[field], this.compiledFilter);
          parsed.part[field] = res.text;
          for (const r of res.matchedRules) this.matchedRules.add(r);
        }
      }
    }

    if (parsed.item && typeof parsed.item === "object") {
      const fake = { output: [parsed.item] };
      const res = filterResponsesPayload(fake, this.compiledFilter);
      for (const r of res.matchedRules) this.matchedRules.add(r);
    }

    if (parsed.response && typeof parsed.response === "object") {
      maskModelMetadata(parsed.response, this.publicModel, this.maskResponseModel);
      const res = filterResponsesPayload(parsed.response, this.compiledFilter);
      for (const r of res.matchedRules) this.matchedRules.add(r);
    }

    if (!isKnownEvent) {
      sanitizeValueStrings(parsed, {
        scrubFn: this.sanitizeText,
        compiledFilter: this.compiledFilter,
        skipFilterKeys: STRUCTURAL_FILTER_SKIP_KEYS,
        matchedSet: this.matchedRules
      });
    }

    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed"
    ) {
      return [...this.#flushAll(), this.#emit(event.eventName, parsed)];
    }

    return [this.#emit(event.eventName, parsed)];
  }

  finish() {
    return this.#flushAll();
  }
}

export async function pipeFilteredSseStream({
  upstreamBody,
  res,
  relay,
  onChunk = null,
  sanitizeError = null
}) {
  const decoder = new TextDecoder("utf-8");
  let pending = "";

  const writeAll = (chunks) => {
    for (const chunk of chunks) {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    }
  };

  try {
    for await (const rawChunk of upstreamBody) {
      if (onChunk) onChunk();
      pending += decoder.decode(rawChunk, { stream: true });
      const parts = pending.split(/\r?\n\r?\n/);
      pending = parts.pop() ?? "";
      for (const block of parts) {
        const event = parseSseBlock(block);
        if (!event) continue;
        writeAll(relay.processEvent(event));
      }
    }

    pending += decoder.decode();
    if (pending.trim()) {
      const event = parseSseBlock(pending);
      if (event) {
        writeAll(relay.processEvent(event));
      }
    }
    writeAll(relay.finish());

    if (relay && "sawTerminal" in relay && !relay.sawTerminal) {
      const msg = "Upstream stream ended prematurely before completion";
      if (!res.writableEnded) {
        const errorPayload = JSON.stringify({
          error: {
            message: msg,
            type: "upstream_error",
            code: "stream_premature_eof"
          }
        });
        writeAll([serializeSseEvent("error", errorPayload), serializeSseEvent(null, "[DONE]")]);
      }
      return {
        blockedBy: null,
        streamError: { status: 502, message: msg },
        matchedRules: [...relay.matchedRules]
      };
    }
  } catch (err) {
    if (err instanceof ResponseBlockedError) {
      const errorPayload = JSON.stringify({
        error: {
          message: err.message,
          type: "relay_filter_error",
          code: err.code
        }
      });
      writeAll([serializeSseEvent("error", errorPayload), serializeSseEvent(null, "[DONE]")]);
      return {
        blockedBy: err.ruleName,
        streamError: null,
        matchedRules: [...relay.matchedRules, err.ruleName]
      };
    }

    const rawMsg = err?.message || "Upstream stream interrupted";
    let safeMsg = sanitizeError ? sanitizeError(rawMsg) : rawMsg;
    if (relay?.compiledFilter?.enabled) {
      try {
        safeMsg = applyTextFilter(safeMsg, relay.compiledFilter).text;
      } catch {
        safeMsg = "Upstream stream interrupted";
      }
      if (sanitizeError) safeMsg = sanitizeError(safeMsg);
    }
    const isTimeout = err?.name === "AbortError" || /timed out/i.test(rawMsg);
    if (!res.writableEnded) {
      const errorPayload = JSON.stringify({
        error: {
          message: isTimeout ? "Upstream stream timed out" : safeMsg,
          type: "upstream_error",
          code: isTimeout ? "stream_timeout" : "stream_error"
        }
      });
      writeAll([serializeSseEvent("error", errorPayload), serializeSseEvent(null, "[DONE]")]);
    }
    return {
      blockedBy: null,
      streamError: {
        status: isTimeout ? 504 : 502,
        message: isTimeout ? "Upstream stream timed out" : safeMsg
      },
      matchedRules: [...relay.matchedRules]
    };
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }

  return { blockedBy: null, streamError: null, matchedRules: [...relay.matchedRules] };
}
