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
  sarvam: {
    apiKey: process.env.SARVAM_API_KEY || '',
    sttModel: process.env.SARVAM_STT_MODEL || 'saaras:v4',
    // hi-IN + codemix: one transcript for Hindi, English and Hinglish callers.
    sttLanguage: process.env.SARVAM_STT_LANGUAGE || 'hi-IN',
    sttMode: process.env.SARVAM_STT_MODE || 'codemix',
    ttsModel: process.env.SARVAM_TTS_MODEL || 'bulbul:v4-flash',
    ttsSpeakerEn: process.env.SARVAM_TTS_SPEAKER_EN || 'simran_en_customer',
    ttsSpeakerHi: process.env.SARVAM_TTS_SPEAKER_HI || 'shubh_enhi_ads',
    ttsSpeakerHinglish: process.env.SARVAM_TTS_SPEAKER_HINGLISH || 'shubh_enhi_ads',
    ttsPace: num(process.env.SARVAM_TTS_PACE, 1.1),
    llmModel: process.env.SARVAM_LLM_MODEL || 'sarvam-105b',
    llmTimeoutMs: num(process.env.SARVAM_LLM_TIMEOUT_MS, 8000),
  },

  // --- Hardening (2026-10) ---
  security: {
    // Comma-separated browser origins allowed to open /call/connect and call the REST API
    // cross-origin. Empty = same-origin only (Origin host must equal the Host header).
    allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    wsAuthTimeoutMs: num(process.env.WS_AUTH_TIMEOUT_MS, 5000),
    wsMaxPayloadBytes: num(process.env.WS_MAX_PAYLOAD_BYTES, 64 * 1024), // hard frame cap (ws lib)
    wsMaxControlBytes: num(process.env.WS_MAX_CONTROL_BYTES, 4 * 1024), // JSON control messages
    wsMaxAudioFrameBytes: num(process.env.WS_MAX_AUDIO_FRAME_BYTES, 32 * 1024),
    wsMaxPendingAuth: num(process.env.WS_MAX_PENDING_AUTH, 100),
    maxUtteranceChars: num(process.env.MAX_UTTERANCE_CHARS, 500),
    // Spoken before the business greeting on every agent call.
    aiDisclosure:
      process.env.AI_DISCLOSURE ?? 'You are speaking with an automated AI assistant, and this call may be recorded.',
  },

  // Per-call resource limits (backpressure + memory).
  callLimits: {
    maxOutboundBufferedBytes: num(process.env.MAX_OUTBOUND_BUFFERED_BYTES, 1024 * 1024),
    maxTurnsPerCall: num(process.env.MAX_TURNS_PER_CALL, 200),
    maxAudioFramesPerSec: num(process.env.MAX_AUDIO_FRAMES_PER_SEC, 100),
    maxCallDurationMs: num(process.env.MAX_CALL_DURATION_MS, 15 * 60_000),
  },

  // Stored call/turn data is deleted by Mongo TTL indexes after this many days.
  retentionDays: num(process.env.RETENTION_DAYS, 30),

  clientCacheTtlMs: num(process.env.CLIENT_CACHE_TTL_MS, 60_000),
  metricsToken: process.env.METRICS_TOKEN || '',

  mongodbUri: process.env.MONGODB_URI || '',
  redisUrl: process.env.REDIS_URL || '',

  // Express 'trust proxy' hops. Render (and most PaaS) put exactly one proxy in front, so the
  // caller's IP is the last X-Forwarded-For entry. Set TRUST_PROXY=0 when nothing sits in front.
  trustProxy: num(process.env.TRUST_PROXY, 1),

  // Public demo: calls without an API key go to the one client flagged isPublicDemo, under
  // these caps, so a public link cannot drain the Sarvam credits.
  demo: {
    maxCallSeconds: num(process.env.DEMO_MAX_CALL_SECONDS, 120),
    maxConcurrentCalls: num(process.env.DEMO_MAX_CONCURRENT_CALLS, 2), // counts every live call
    callsPerIpPerHour: num(process.env.DEMO_CALLS_PER_IP_PER_HOUR, 3),
    dailyVoiceMinutesCap: num(process.env.DAILY_VOICE_MINUTES_CAP, 15),
    videoUrl: process.env.DEMO_VIDEO_URL || '',
  },
};
