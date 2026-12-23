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
    // Browser voice: the agent's speech comes out of the speakers outside the page's echo
    // cancellation, so barge-in needs a louder and longer run of speech to tell the caller
    // apart from the agent's own voice in the mic.
    // ms of loud frames within the last second (speech has gaps; a gap-free run is too slow).
    browserBargeInMs: num(process.env.VAD_BROWSER_BARGE_IN_MS, 400),
    browserBargeInEnergyFactor: num(process.env.VAD_BROWSER_BARGE_IN_ENERGY_FACTOR, 2.5),
  },

  providers: {
    stt: process.env.STT_PROVIDER || 'echo', // groq | echo
    tts: process.env.TTS_PROVIDER || 'echo', // echo (test tones); live calls speak in the browser
    dialogue: process.env.DIALOGUE_PROVIDER || 'stub', // groq | stub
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

  // Groq free tier only. Model ids and limits: console.groq.com/docs/models, /rate-limits.
  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    llmModel: process.env.GROQ_LLM_MODEL || 'openai/gpt-oss-20b', // live calls
    // A different model for the eval, so test runs draw on a separate per-model daily quota.
    // Eval runs use a different model from the live one (separate daily quota). gpt-oss-120b
    // phrases like the live gpt-oss-20b (0 guard rewrites in eval/benchmark.md); qwen did not.
    evalModel: process.env.GROQ_EVAL_MODEL || 'openai/gpt-oss-120b',
    sttModel: process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo',
    timeoutMs: num(process.env.GROQ_TIMEOUT_MS, 8000),
    // Extra max_completion_tokens for gpt-oss's reasoning, on top of the reply budget.
    reasoningHeadroomTokens: num(process.env.GROQ_REASONING_HEADROOM_TOKENS, 128),
    sttTimeoutMs: num(process.env.GROQ_STT_TIMEOUT_MS, 10000),
    // Requests a day per model on the free key, used until Groq's own headers have been seen.
    requestsPerDay: num(process.env.GROQ_RPD_LIMIT, 100),
    // New demo calls are typed instead of spoken once Whisper's day (requests or audio) reaches this share;
    // calls already going may use the rest.
    budgetFraction: num(process.env.GROQ_BUDGET_FRACTION, 0.8),
    // Not reported in Groq's headers, so taken from the free-tier table and counted locally.
    tokensPerDay: num(process.env.GROQ_TPD_LIMIT, 200_000),
    sttAudioSecondsPerDay: num(process.env.GROQ_STT_ASD_LIMIT, 28_800),
    // Optional overrides for requests/day; by default the value Groq's headers report is used.
    llmRequestBudget: num(process.env.DAILY_LLM_REQUEST_BUDGET, 0),
    sttRequestBudget: num(process.env.DAILY_STT_REQUEST_BUDGET, 0),
    // Engine actions whose reply goes through the LLM; the rest (first quote, clarify, deal, last price)
    // use the fixed template, which costs no request. Bargaining turns repeat within a call, so those
    // are worth fresh wording. "all" sends every action to the LLM.
    phraseActions: (process.env.LLM_PHRASE_ACTIONS || 'counter,hold')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  // --- Hardening (2026-10) ---
  // The agent's voice: Microsoft Edge's free read-aloud voices (no key). EDGE_TTS=off leaves
  // every call to the browser's own voice. Moods are prosody only (see services/tts/moods.js).
  edgeTts: {
    enabled: (process.env.EDGE_TTS || 'on') !== 'off',
    voice: process.env.EDGE_TTS_VOICE || 'en-IN-NeerjaNeural',
    timeoutMs: num(process.env.EDGE_TTS_TIMEOUT_MS, 6000),
  },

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
  // these caps, so a public link cannot use up the Groq free-tier quota.
  demo: {
    maxCallSeconds: num(process.env.DEMO_MAX_CALL_SECONDS, 120),
    maxConcurrentCalls: num(process.env.DEMO_MAX_CONCURRENT_CALLS, 1), // counts every live call
    callsPerIpPerHour: num(process.env.DEMO_CALLS_PER_IP_PER_HOUR, 2),
    // Every demo call, profile or not, per network per day (offices and mobile networks share IPs).
    callsPerIpPerDay: num(process.env.DEMO_CALLS_PER_IP_PER_DAY, 10),
    dailyVoiceMinutesCap: num(process.env.DAILY_VOICE_MINUTES_CAP, 30),
    videoUrl: process.env.DEMO_VIDEO_URL || '',
    // Demo calls need the visitor's profile (name, mobile, email, role) first. Off by default:
    // the agent asks each caller for name and number on the call. DEMO_REQUIRE_PROFILE=true turns it on.
    requireProfile: process.env.DEMO_REQUIRE_PROFILE === 'true',
    // Demo calls per account (one per browser) per India day; then "try again tomorrow".
    callsPerAccountPerDay: num(process.env.DEMO_CALLS_PER_ACCOUNT_PER_DAY, 3),
  },
};
