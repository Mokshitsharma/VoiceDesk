/**
 * Streaming speech-to-text interface. Keep vendors behind this so latency /
 * quality tuning can swap Whisper <-> Deepgram <-> others without touching the
 * call pipeline (spec §10.2).
 *
 * Lifecycle per call:
 *   const stt = createStt();
 *   stt.on('partial', ({ text }) => ...)
 *   stt.on('final',   ({ text }) => ...)   // end of an utterance
 *   stt.pushAudio(pcm16Buffer)             // called for every inbound frame
 *   stt.endUtterance()                     // VAD detected end-of-speech
 *   await stt.close()
 */
import { EventEmitter } from 'node:events';

export class SttProvider extends EventEmitter {
  /** @param {Buffer} _pcm16  mono Int16LE at config.audio.sampleRate */
  pushAudio(_pcm16) {
    throw new Error('SttProvider.pushAudio not implemented');
  }

  /** Signal that the current utterance is complete; should emit a 'final'. */
  endUtterance() {
    throw new Error('SttProvider.endUtterance not implemented');
  }

  async close() {}
}
