/**
 * Tiny counter store for rate limits: Redis when REDIS_URL is set and reachable, else
 * process memory. Two operations, both with a TTL:
 *   incrBy(key, n, ttlMs) -> new value
 *   get(key)              -> current value (0 if unset)
 * The in-memory fallback is per process, which is all a single Render free instance needs.
 */
export class MemoryCounterStore {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.map = new Map(); // key -> { v, exp }
  }
  #live(key) {
    const e = this.map.get(key);
    if (e && e.exp <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return e;
  }
  async incrBy(key, n, ttlMs) {
    const e = this.#live(key);
    if (e) {
      e.v += n;
      return e.v;
    }
    this.map.set(key, { v: n, exp: this.now() + ttlMs });
    if (this.map.size > 10_000) this.#sweep();
    return n;
  }
  async get(key) {
    return this.#live(key)?.v ?? 0;
  }
  #sweep() {
    const t = this.now();
    for (const [k, e] of this.map) if (e.exp <= t) this.map.delete(k);
  }
}

export class RedisCounterStore {
  constructor(redis, fallback = new MemoryCounterStore()) {
    this.redis = redis;
    this.fallback = fallback;
  }
  #ok() {
    return this.redis?.status === 'ready';
  }
  async incrBy(key, n, ttlMs) {
    if (!this.#ok()) return this.fallback.incrBy(key, n, ttlMs);
    const v = await this.redis.incrbyfloat(key, n);
    await this.redis.pexpire(key, ttlMs, 'NX').catch(() => this.redis.pexpire(key, ttlMs));
    return Number(v);
  }
  async get(key) {
    if (!this.#ok()) return this.fallback.get(key);
    return Number((await this.redis.get(key)) || 0);
  }
}
