import dotenv from 'dotenv';

dotenv.config();

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const config = {
  port: num(process.env.PORT, 3000),
  logLevel: process.env.LOG_LEVEL || 'info',

  audio: {
    sampleRate: num(process.env.AUDIO_SAMPLE_RATE, 16000),
    vadSilenceMs: num(process.env.VAD_SILENCE_MS, 700),
    vadEnergyThreshold: num(process.env.VAD_ENERGY_THRESHOLD, 0.015),
    // sustained voiced duration required to treat it as real barge-in, not a
    // single-frame mic pop or speaker-bleed blip while the agent is talking
    vadBargeInMs: num(process.env.VAD_BARGE_IN_MS, 200),
  },

  providers: {
    stt: process.env.STT_PROVIDER || 'echo',
    tts: process.env.TTS_PROVIDER || 'echo',
    dialogue: process.env.DIALOGUE_PROVIDER || 'stub',
  },

  // Caps on /call/connect — each call opens a paid STT websocket + per-turn
  // paid TTS/LLM calls. Per-IP/global stay as defense-in-depth against a
  // leaked key or raw abuse; per-client is the primary cap now that every
  // call is authenticated to exactly one business (spec §3).
  limits: {
    maxConcurrentCalls: num(process.env.MAX_CONCURRENT_CALLS, 20),
    maxConcurrentCallsPerIp: num(process.env.MAX_CONCURRENT_CALLS_PER_IP, 3),
    maxCallsPerIpPerMinute: num(process.env.MAX_CALLS_PER_IP_PER_MIN, 6),
    maxConcurrentCallsPerClient: num(process.env.MAX_CONCURRENT_CALLS_PER_CLIENT, 5),
  },

  // REST rate limit on /api/clients/* — keyed by client (from the resolved
  // API key), not IP, per spec §3. Applied after requireApiKey.
  clientRateLimit: {
    windowMs: num(process.env.CLIENT_RATE_LIMIT_WINDOW_MS, 60_000),
    max: num(process.env.CLIENT_RATE_LIMIT_MAX, 60),
  },

  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
  },
  deepgram: {
    apiKey: process.env.DEEPGRAM_API_KEY || '',
    model: process.env.DEEPGRAM_MODEL || 'nova-2',
    language: process.env.DEEPGRAM_LANGUAGE || '',
    ttsModel: process.env.DEEPGRAM_TTS_MODEL || 'aura-asteria-en',
  },
  whisper: { bin: process.env.WHISPER_BIN || '' },
  piper: { bin: process.env.PIPER_BIN || '', voice: process.env.PIPER_VOICE || '' },

  mongodbUri: process.env.MONGODB_URI || '',
  redisUrl: process.env.REDIS_URL || '',

  // Public demo (scripts/demo-start.mjs): the demo business's key is handed to every visitor via
  // GET /demo-config. Off unless DEMO_MODE=true, so a real deployment never exposes a key.
  demoApiKey: process.env.DEMO_MODE === 'true' ? process.env.DEMO_API_KEY || '' : '',
};
