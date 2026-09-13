/**
 * AudioWorkletProcessor that forwards raw mono mic frames (Float32, at the
 * AudioContext's native sample rate) to the main thread, which downsamples to
 * 16 kHz PCM16 and ships them over the WebSocket.
 *
 * Kept deliberately dumb — no resampling here — so all format handling lives in
 * one place (app.js) and is easy to tune.
 */
class RecorderProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0]) {
      // copy: the underlying buffer is reused by the engine after process()
      this.port.postMessage(input[0].slice(0));
    }
    return true;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);
