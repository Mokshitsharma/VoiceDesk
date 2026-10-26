/**
 * Minimal circuit breaker per external dependency (Groq, Deepgram STT/TTS).
 * closed -> (failureThreshold consecutive failures) -> open -> (resetMs) -> half_open.
 * half_open lets one trial call through: success closes, failure re-opens.
 */
export class CircuitBreaker {
  constructor(name, { failureThreshold = 3, resetMs = 30_000, now = () => Date.now() } = {}) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetMs = resetMs;
    this.now = now;
    this.reset();
  }

  reset() {
    this.state = 'closed';
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpenInFlight = false;
  }

  canRequest() {
    if (this.state === 'open' && this.now() - this.openedAt >= this.resetMs) {
      this.state = 'half_open';
      this.halfOpenInFlight = false;
    }
    if (this.state === 'open') return false;
    if (this.state === 'half_open') {
      if (this.halfOpenInFlight) return false;
      this.halfOpenInFlight = true;
    }
    return true;
  }

  onSuccess() {
    this.failures = 0;
    this.state = 'closed';
    this.halfOpenInFlight = false;
  }

  onFailure() {
    this.failures++;
    this.halfOpenInFlight = false;
    if (this.state === 'half_open' || this.failures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAt = this.now();
    }
  }

  async exec(fn) {
    if (!this.canRequest()) throw new CircuitOpenError(this.name);
    try {
      const out = await fn();
      this.onSuccess();
      return out;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }
}

export class CircuitOpenError extends Error {
  constructor(name) {
    super(`circuit open: ${name}`);
    this.code = 'CIRCUIT_OPEN';
  }
}

/** Process-wide breakers, one per external dependency. */
export const breakers = {
  llm: new CircuitBreaker('groq'),
  stt: new CircuitBreaker('deepgram_stt'),
  tts: new CircuitBreaker('deepgram_tts'),
};
