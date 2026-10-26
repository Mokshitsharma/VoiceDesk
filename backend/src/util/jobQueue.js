/**
 * Bounded in-process queue for post-call work (persisting call + turn records).
 * Retries with exponential backoff + jitter (jobs must be idempotent: they upsert by
 * callId) and moves jobs that exhaust retries to a bounded dead-letter list.
 */
export class JobQueue {
  constructor({ name = 'jobs', maxSize = 1000, concurrency = 2, maxAttempts = 3, baseDelayMs = 200, log = null } = {}) {
    Object.assign(this, { name, maxSize, concurrency, maxAttempts, baseDelayMs, log });
    this.queue = [];
    this.running = 0;
    this.deadLetter = [];
    this.processed = 0;
    this.idleWaiters = [];
  }

  /** @returns {boolean} false if the queue is full (job dropped and logged). */
  push(job) {
    if (this.queue.length >= this.maxSize) {
      this.log?.warn({ queue: this.name }, 'job queue full — dropping job');
      return false;
    }
    this.queue.push({ ...job, attempts: 0 });
    this.#pump();
    return true;
  }

  get size() {
    return this.queue.length + this.running;
  }

  #pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.running++;
      this.#run(job).finally(() => {
        this.running--;
        this.#pump();
        if (this.size === 0) this.idleWaiters.splice(0).forEach((r) => r());
      });
    }
  }

  async #run(job) {
    for (;;) {
      job.attempts++;
      try {
        await job.run();
        this.processed++;
        return;
      } catch (err) {
        if (job.attempts >= this.maxAttempts) {
          if (this.deadLetter.length >= this.maxSize) this.deadLetter.shift();
          this.deadLetter.push({ id: job.id, error: err.message, at: new Date().toISOString() });
          this.log?.error({ queue: this.name, id: job.id, err: err.message }, 'job moved to dead-letter');
          return;
        }
        const delay = this.baseDelayMs * 2 ** (job.attempts - 1) * (0.5 + Math.random());
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /** Resolves true when all queued + running jobs finish, false on timeout. */
  drain(timeoutMs = 5000) {
    if (this.size === 0) return Promise.resolve(true);
    return Promise.race([
      new Promise((r) => this.idleWaiters.push(() => r(true))),
      new Promise((r) => setTimeout(() => r(false), timeoutMs).unref()),
    ]);
  }
}
