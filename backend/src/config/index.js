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
  },

  providers: {
    stt: process.env.STT_PROVIDER || 'echo',
    tts: process.env.TTS_PROVIDER || 'echo',
    dialogue: process.env.DIALOGUE_PROVIDER || 'stub',
  },

  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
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
};
