# VoiceDesk Bargain: audit and plan

## Audit of VoiceDesk (branch hardening/2026-10, HEAD 2a6b5d4)

| Layer | Today | In Bargain |
|---|---|---|
| Transport | Node `ws`, first-message auth, frame/size/rate caps, barge-in (`backend/src/ws/callHandler.js`) | FastAPI WebSocket, same protocol ideas (JSON control + binary audio, caps, barge-in cancel) |
| VAD | Server-side RMS energy VAD on PCM16 frames | Silero VAD in the browser (`@ricky0123/vad-web` 0.0.31) |
| STT | Deepgram streaming (paid credits) + echo stub | Groq `whisper-large-v3-turbo` (free tier) on one WAV per utterance |
| LLM | Groq chat completions, `openai/gpt-oss-20b`, hardened prompt, zero-LLM fast paths | Groq 8B extraction (JSON mode) + 70B streamed replies; engine decides prices |
| Business logic | Deterministic booking flow (`services/booking`) | Deterministic negotiation engine (`app/negotiation`) |
| TTS | Deepgram Aura + echo-tone fallback behind a circuit breaker | edge-tts (free), Piper fallback, silent fallback |
| Storage | MongoDB (Mongoose) + Redis | SQLite (SQLAlchemy) |
| Frontend | Vanilla HTML/JS call console + admin, dark "switchboard" tokens | Call page reuses `tokens.css` look; admin is Jinja2 + HTMX |
| Telephony | None exists | Nothing to flag |
| Ops | Docker, compose, Terraform, CI, ADRs, eval harness | One Dockerfile for Hugging Face Spaces |

## Why a new Python service instead of editing the Node backend

The spec requires Python in every layer: pytest, hypothesis, rapidfuzz, edge-tts, Jinja2, SQLite, and `app/negotiation/`.
The Node backend is tested and works, so it stays untouched.
Bargain lives in `bargain/` on branch `bargain` and reuses the existing patterns:

- the design tokens
- first-message WebSocket handshake
- frame caps
- treating caller text as quoted data in prompts
- the circuit-breaker style fallbacks for TTS

## Layout

```
bargain/
  app/config.py, db.py, models.py, seed.py, catalog.py
  app/negotiation/   pricing.py (tiers, floors, ladders), engine.py (policy, cart, snapshot)
  app/customers.py   phone normalisation, capture flow, upsert + consent
  app/llm/           groq.py, extract.py, numbers.py, reply.py, guard.py, chunker.py, lang.py
  app/voice/         stt.py, tts.py, fillers
  app/call/          session.py (turn pipeline), ws.py
  app/web/           admin, analytics, templates, static (call page)
  app/sim/           red-team simulator (CLI + admin button)
  tests/
```

## Work order

Each step is one commit. Tests run after every step.

1. Audit and plan
2. Data model and seed
3. Negotiation engine and tests
4. Customer capture and tests
5. LLM layer and guard
6. Call page
7. Admin
8. Analytics
9. Simulator
10. README
