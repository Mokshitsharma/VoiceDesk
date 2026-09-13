/**
 * Audio wire format on the WebSocket:
 *   binary frames  = mono PCM, signed 16-bit little-endian, AUDIO_SAMPLE_RATE Hz
 *   text frames    = JSON control / events
 *
 * Both directions use the same PCM format so Phase 1 can echo frames straight
 * back. Providers (STT/TTS) convert to/from whatever they need internally.
 */

/** Node Buffer (Int16LE) -> Float32Array in [-1, 1). */
export function pcm16ToFloat32(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Float32Array(buf.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

/** Float32Array in [-1, 1] -> Node Buffer (Int16LE). */
export function float32ToPcm16(float32) {
  const buf = Buffer.allocUnsafe(float32.length * 2);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    buf.writeInt16LE((s < 0 ? s * 0x8000 : s * 0x7fff) | 0, i * 2);
  }
  return buf;
}

/** Root-mean-square energy (0..1) of a PCM16 buffer — cheap VAD signal. */
export function rms(buf) {
  if (!buf || buf.byteLength < 2) return 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let sum = 0;
  const n = buf.byteLength / 2;
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(i * 2, true) / 0x8000;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

export function frameDurationMs(buf, sampleRate) {
  return (buf.byteLength / 2 / sampleRate) * 1000;
}
