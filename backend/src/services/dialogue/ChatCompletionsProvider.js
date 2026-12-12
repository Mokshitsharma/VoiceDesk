/**
 * Minimal OpenAI-compatible chat-completions client, shared by the Sarvam and Groq
 * providers. One method: complete(messages) -> assistant text. Short replies only:
 * the caller passes max_tokens; a timeout aborts the request.
 */
export class ChatCompletionsProvider {
  /**
   * @param {{ name: string, url: string, headers: object, model: string, extraBody?: object,
   *   fetchImpl?: typeof fetch, timeoutMs?: number }} opts
   */
  constructor({ name, url, headers, model, extraBody = {}, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
    Object.assign(this, { name, url, headers, model, extraBody, timeoutMs });
    this.fetch = fetchImpl;
  }

  /**
   * @param {Array<{role: string, content: string}>} messages
   * @param {{ maxTokens?: number, temperature?: number, json?: boolean }} [opts]
   */
  async complete(messages, { maxTokens = 120, temperature = 0.4, json = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify({
          model: this.model,
          messages,
          temperature,
          max_tokens: maxTokens,
          ...(json ? { response_format: { type: 'json_object' } } : {}),
          ...this.extraBody,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`${this.name} ${res.status}: ${body.slice(0, 200)}`);
      }
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error(`${this.name} returned empty content`);
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
}
