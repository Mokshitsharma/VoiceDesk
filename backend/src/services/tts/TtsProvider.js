/**
 * Text-to-speech interface. Vendors (Piper, Coqui, cloud) stay behind this so
 * they can be swapped for latency/quality tuning (spec §10.2).
 *
 * `synthesize` returns an async iterable of PCM16 chunks (mono Int16LE at
 * config.audio.sampleRate) so audio can start streaming to the caller before
 * the whole utterance is rendered. It must stop promptly if `signal` aborts —
 * that is how barge-in cuts the agent off mid-sentence (spec §10.4).
 */
export class TtsProvider {
  /**
   * @param {string} _text
   * @param {{ signal?: AbortSignal, voicePersona?: string, language?: string }} _opts
   * @returns {AsyncIterable<Buffer>}
   */
  async *synthesize(_text, _opts = {}) {
    throw new Error('TtsProvider.synthesize not implemented');
    // eslint-disable-next-line no-unreachable
    yield Buffer.alloc(0);
  }

  async close() {}
}
