import { config } from '../../config/index.js';
import { ChatCompletionsProvider } from './ChatCompletionsProvider.js';

export const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

/** Fallback LLM: Groq's OpenAI-compatible API (DIALOGUE_PROVIDER=groq). */
export class GroqDialogueProvider extends ChatCompletionsProvider {
  constructor({ fetchImpl, timeoutMs = 8000 } = {}) {
    super({
      name: 'groq',
      url: GROQ_URL,
      headers: { Authorization: `Bearer ${config.groq.apiKey}` },
      model: config.groq.model,
      // ignored by non-reasoning models; keeps gpt-oss from spending the budget on hidden reasoning
      extraBody: { reasoning_effort: 'low' },
      fetchImpl,
      timeoutMs,
    });
  }
}
