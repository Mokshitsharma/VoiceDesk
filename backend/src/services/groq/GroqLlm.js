import { performance } from 'node:perf_hooks';
import { config } from '../../config/index.js';
import { groqPost, GroqBudgetError } from './client.js';
import { quotaStatus, recordUsage } from './quota.js';

/**
 * Per-model request options, from console.groq.com/docs/reasoning:
 * - gpt-oss: reasoning cannot be switched off; `reasoning_effort: "low"` keeps it short and
 *   `include_reasoning: false` drops it from the response (its tokens are still billed and
 *   counted in completion_tokens).
 * - qwen3: `reasoning_effort: "none"` disables reasoning.
 */
/**
 * gpt-oss always reasons, and its reasoning tokens count against max_completion_tokens: with
 * a bare 80 the reply was cut off mid-sentence (13 Dec run: 64 of 80 tokens were reasoning).
 * So reasoning models get this headroom on top of the reply budget. Only tokens actually
 * generated are billed and counted.
 */
export const reasoningHeadroom = (model) => (/gpt-oss/i.test(model) ? config.groq.reasoningHeadroomTokens : 0);

export function modelOptions(model) {
  if (/gpt-oss/i.test(model)) return { reasoning_effort: 'low', include_reasoning: false };
  if (/qwen3/i.test(model)) return { reasoning_effort: 'none' };
  return {};
}

/** Groq usage -> { prompt, completion, reasoning, total }. */
export function usageOf(u) {
  if (!u) return null;
  return {
    prompt: u.prompt_tokens ?? 0,
    completion: u.completion_tokens ?? 0,
    reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0,
    total: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
  };
}

/**
 * Groq chat completions. `complete()` returns the whole reply; `stream()` yields text deltas
 * as they arrive. Both check the daily budget first, count real token usage, and report it
 * through opts.onUsage({ prompt, completion, reasoning, total, firstTokenMs, totalMs }).
 */
export class GroqLlm {
  constructor({ model = config.groq.llmModel, budgetThreshold = 1, maxWaitSec = 0, fetchImpl, sleep } = {}) {
    // maxWaitSec 0: on a live call the template answers at once instead of waiting out a rate limit.
    Object.assign(this, { model, budgetThreshold, maxWaitSec, fetchImpl, sleep });
    this.name = 'groq';
  }

  #body(messages, { maxTokens = 80, temperature = 0.5, json = false, stream = false }) {
    return {
      model: this.model,
      messages,
      temperature,
      max_completion_tokens: maxTokens + reasoningHeadroom(this.model),
      ...modelOptions(this.model),
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }

  async #checkBudget() {
    const q = await quotaStatus(this.model, { threshold: this.budgetThreshold });
    if (q.exhausted) throw new GroqBudgetError(this.model, q.binding);
  }

  async complete(messages, opts = {}) {
    await this.#checkBudget();
    const t0 = performance.now();
    const res = await groqPost('/chat/completions', { model: this.model, json: this.#body(messages, opts), signal: opts.signal, fetchImpl: this.fetchImpl, sleep: this.sleep, maxWaitSec: this.maxWaitSec });
    const data = await res.json();
    const usage = usageOf(data.usage);
    if (usage) await recordUsage(this.model, { tokens: usage.total });
    const ms = Math.round(performance.now() - t0);
    opts.onUsage?.({ ...(usage || {}), firstTokenMs: ms, totalMs: ms, model: this.model });
    const finish = data.choices?.[0]?.finish_reason;
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error(`groq returned empty content (finish_reason ${finish ?? '?'})`);
    // A reply cut off by the token limit is half a sentence: never speak it.
    if (finish === 'length') throw new Error('groq reply truncated (finish_reason length)');
    return text;
  }

  /** Async iterable of text deltas. Abort with opts.signal (barge-in). */
  async *stream(messages, opts = {}) {
    await this.#checkBudget();
    const t0 = performance.now();
    const body = this.#body(messages, { ...opts, stream: true });
    const res = await groqPost('/chat/completions', { model: this.model, json: body, signal: opts.signal, fetchImpl: this.fetchImpl, sleep: this.sleep, maxWaitSec: this.maxWaitSec });
    const dec = new TextDecoder();
    let generatedChars = 0;
    this.lastFinishReason = null;
    let buf = '';
    let usage = null;
    let firstTokenMs = null;
    try {
      for await (const part of res.body) {
        buf += dec.decode(part, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let j;
          try {
            j = JSON.parse(data);
          } catch {
            continue;
          }
          if (j.usage) usage = usageOf(j.usage);
          if (j.choices?.[0]?.finish_reason) this.lastFinishReason = j.choices[0].finish_reason;
          const delta = j.choices?.[0]?.delta?.content;
          if (delta) {
            if (firstTokenMs == null) firstTokenMs = Math.round(performance.now() - t0);
            generatedChars += delta.length;
            yield delta;
          }
        }
      }
    } finally {
      // An aborted stream (barge-in) never gets its usage chunk: estimate ~4 chars per token so
      // the daily token count does not drift low.
      const estimated = !usage;
      if (estimated) {
        const prompt = Math.ceil(JSON.stringify(body.messages).length / 4);
        const completion = Math.ceil(generatedChars / 4);
        usage = { prompt, completion, reasoning: 0, total: prompt + completion };
      }
      await recordUsage(this.model, { tokens: usage.total });
      opts.onUsage?.({ ...usage, estimated, firstTokenMs, totalMs: Math.round(performance.now() - t0), model: this.model, aborted: !!opts.signal?.aborted });
    }
  }
}
