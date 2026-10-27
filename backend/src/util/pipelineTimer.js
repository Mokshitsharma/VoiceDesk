import { performance } from 'node:perf_hooks';
import { observe } from './metrics.js';

/**
 * Tracks latency across one turn of the voice pipeline:
 *   audio_received -> stt_done -> llm_done -> tts_first_audio
 *
 * Latency is the #1 risk for this project (spec §10.3). Every turn logs a
 * breakdown so bottleneck stages are visible immediately.
 */
export class PipelineTimer {
  constructor(logger, turnId) {
    this.logger = logger;
    this.turnId = turnId;
    this.marks = new Map();
    this.mark('audio_received');
  }

  mark(name) {
    this.marks.set(name, performance.now());
  }

  /** ms between two marks (or from the first mark if `from` omitted). */
  delta(to, from) {
    const a = this.marks.get(from ?? 'audio_received');
    const b = this.marks.get(to);
    return a != null && b != null ? Math.round((b - a) * 100) / 100 : null; // 0.01 ms resolution
  }

  summary() {
    return {
      turnId: this.turnId,
      stt_ms: this.delta('stt_done', 'audio_received'),
      llm_ms: this.delta('llm_done', 'stt_done'),
      tts_ms: this.delta('tts_first_audio', 'llm_done'),
      total_ms: this.delta('tts_first_audio', 'audio_received'),
    };
  }

  log() {
    const s = this.summary();
    for (const k of ['stt_ms', 'llm_ms', 'tts_ms', 'total_ms']) observe(`voicedesk_turn_${k}`, s[k]);
    const slow = s.total_ms != null && s.total_ms > 1500; // spec §2 target
    this.logger[slow ? 'warn' : 'info'](s, 'pipeline turn complete');
    return s;
  }
}
