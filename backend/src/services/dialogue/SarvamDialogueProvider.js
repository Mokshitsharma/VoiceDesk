import { config } from '../../config/index.js';
import { ChatCompletionsProvider } from './ChatCompletionsProvider.js';

export const SARVAM_CHAT_URL = 'https://api.sarvam.ai/v1/chat/completions';

/**
 * Sarvam chat completions (default model sarvam-105b). Thinking is on by default for
 * sarvam-105b and its tokens count against max_tokens, so it is switched off with
 * reasoning_effort: null (per docs.sarvam.ai) to keep short replies inside ~120 tokens.
 */
export class SarvamDialogueProvider extends ChatCompletionsProvider {
  constructor({ fetchImpl, timeoutMs = config.sarvam.llmTimeoutMs } = {}) {
    super({
      name: 'sarvam',
      url: SARVAM_CHAT_URL,
      headers: { 'api-subscription-key': config.sarvam.apiKey },
      model: config.sarvam.llmModel,
      extraBody: { reasoning_effort: null },
      fetchImpl,
      timeoutMs,
    });
  }
}
