// Loaded with `node --import` before any test file: offline, quiet, deterministic.
process.env.NODE_ENV = 'test';
process.env.STT_PROVIDER = 'echo';
process.env.TTS_PROVIDER = 'echo';
process.env.DIALOGUE_PROVIDER = 'stub';
process.env.GROQ_API_KEY = '';
process.env.MONGODB_URI = '';
process.env.REDIS_URL = '';
