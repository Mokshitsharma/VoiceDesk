# Technical requirements

Author: Mokshit Sharma

## Stack

Node.js backend with Express 4, Mongoose 8, ioredis 5, ws 8, pino 9, helmet 8, express-rate-limit 8 and chrono-node 2. The frontend is plain HTML and JavaScript. Terraform for AWS is in `infra/`.

## Modules (`backend/src/`)

| Path | Responsibility |
|---|---|
| `app.js`, `index.js` | HTTP app, middleware and startup |
| `api/clients.js` | Client REST routes |
| `middleware/auth.js` | API key check |
| `models/` | `Booking`, `CallSession`, `Client` |
| `services/stt`, `services/tts`, `services/dialogue` | Provider implementations |
| `services/booking` | Booking flow |
| `services/calls` | Call sessions |
| `ws/` | Audio, call handling and call limits |
| `util/` | Circuit breaker, job queue, logger, metrics, pipeline timer, redaction, sanitising |

## Audio

Mono PCM, Int16 little-endian, 16 kHz. Limits per call: 64 KB per message, 32 KB per audio frame, 100 frames/s, 200 turns, 15 minutes.

## Environment variables (names only)

`PORT`, `LOG_LEVEL`, `AUDIO_SAMPLE_RATE`, `VAD_SILENCE_MS`, `VAD_ENERGY_THRESHOLD`, `VAD_BARGE_IN_MS`, `STT_PROVIDER`, `TTS_PROVIDER`, `DIALOGUE_PROVIDER`, `GROQ_API_KEY`, `GROQ_MODEL`, `DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE`, `DEEPGRAM_TTS_MODEL`, `WHISPER_BIN`, `PIPER_BIN`, `PIPER_VOICE`, `MONGODB_URI`, `REDIS_URL`, `MAX_CONCURRENT_CALLS`, `MAX_CONCURRENT_CALLS_PER_IP`, `MAX_CALLS_PER_IP_PER_MIN`, `MAX_CONCURRENT_CALLS_PER_CLIENT`, `CLIENT_RATE_LIMIT_WINDOW_MS`, `CLIENT_RATE_LIMIT_MAX`. See `backend/.env.example` for the full list.

## Performance notes

The README reports synthetic offline results from `npm run eval`, which were not reproduced here. Measured in this review: 59 tests in 25 s.
