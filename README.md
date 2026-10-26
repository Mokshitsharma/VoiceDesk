# VoiceDesk

Real-time AI voice receptionist for local businesses. Browser call → WebSocket
audio pipeline → STT → dialogue → TTS, with barge-in. See
[`ai-voice-agent-spec.md`](./ai-voice-agent-spec.md) for the full spec.

## Status — all 6 phases built (MVP scope complete)

| Phase | Scope | State |
|---|---|---|
| **1** | WebRTC/WebSocket audio streaming skeleton (echo, no AI) | ✅ done |
| **2** | Integrate STT (live transcripts) | ✅ `DeepgramSttProvider` (streaming WS, interim + final transcripts); Whisper adapter still pending |
| **3** | LLM dialogue manager + conversation state | ✅ `GroqDialogueProvider` (model set via `GROQ_MODEL`, default `openai/gpt-oss-20b` — cheap and fast) behind escalation/FAQ/booking fast paths; conversation state machine already in place |
| **4** | TTS + full round-trip, latency tuning | ✅ `DeepgramTtsProvider` (Aura, streaming, 16kHz native — no resample); `PipelineTimer` breakdown in place; Piper adapter + latency tuning pass still pending |
| **5** | Booking flow + FAQ knowledge base | ✅ `BookingFlow` — multi-turn name → phone → day/time slot-filling against `businessHours`/existing bookings, with confirm/cancel; FAQ lookup already in place since Phase 1 |
| **6** | Admin panel + transcript viewer | ✅ `frontend/admin.html` — create/select a client, edit greeting/persona/hours/FAQs/escalation keywords, browse call transcripts and bookings |

Phase 1 validates the hardest infra piece — browser mic → backend → browser
playback — with zero AI in the loop (spec §10.1). The AI phases slot into the
provider interfaces (`SttProvider`, `TtsProvider`, `DialogueManager`) without
touching the call pipeline.

## Run the demo

```bash
cd backend
cp .env.example .env      # then set MONGODB_URI — required now, see below
npm install
npm run dev
```

**MongoDB is required**, not optional — every call and every `/api/clients/*`
request authenticates via a per-client API key looked up in the `Client`
collection (spec audit follow-up: no more shared admin token, no more
anonymous calls). Redis is still fully optional/unused. Point `MONGODB_URI` at
a local MongoDB or a free Atlas cluster, then provision a test business:

```bash
npm run seed:client -- "Test Business"
# prints an id and an apiKey (vd_...) — paste that key into the call demo
# page's "API key" field, or the admin panel's login gate
```

Open <http://localhost:3000>, paste the key, pick **Echo test**, click **Call
now**, allow the mic (use headphones). You should hear your own voice streamed
back through the server. Switch to **Live agent** to exercise the full
pipeline and watch the latency breakdown log in the backend console.

## Auth & rate limiting

Every business gets its own API key (`Client.apiKey`, generated server-side —
see `scripts/create-client.mjs`), and every route/connection authenticates as
exactly that business:

- **REST** (`/api/clients/*`): `x-api-key` header, checked by
  `middleware/auth.js#requireApiKey`, which attaches `req.client`. Every route
  handler reads/writes `req.client` only — never a `:id` from the URL — so one
  key can never touch another business's config, transcripts, or bookings.
  There's no `GET /` (list) or `POST /` (create) anymore; creation is
  `npm run seed:client`, an operator action, not a public endpoint.
- **WebSocket** (`/call/connect`): `?apiKey=...` on the connect URL, resolved
  and validated at the HTTP upgrade stage — before the socket is ever
  accepted — in `index.js`'s `server.on('upgrade', ...)` handler. A bad or
  missing key gets a real `401` and the connection is destroyed; `CallHandler`
  never sees it.
- **Rate limits**, all configurable via env (see `.env.example`): a per-client
  REST limit (`CLIENT_RATE_LIMIT_MAX`, default 60/min), and three independent
  caps on concurrent calls — global, per-IP (defense-in-depth), and per-client
  (`MAX_CONCURRENT_CALLS_PER_CLIENT`, default 5, the primary one now that
  every call is authenticated). Rejected calls get an HTTP `429` at the
  upgrade stage, before any STT/TTS/LLM cost is incurred.

## Admin panel

Open <http://localhost:3000/admin.html>, paste a business's API key. Each key
manages exactly that one business — there's no picker, since a key can't see
anyone else's data. Edit greeting/persona/hours/FAQ knowledge
base/escalation keywords, and browse that business's own call transcripts and
bookings.

To exercise real transcription, set `STT_PROVIDER=deepgram` and `DEEPGRAM_API_KEY`
in `.env` (free tier at deepgram.com), then use the **Agent** mode in the demo.
Without a key, `agent` mode falls back to the Phase 1 echo STT stub.

To exercise real LLM replies, also set `DIALOGUE_PROVIDER=groq` and `GROQ_API_KEY`
(free tier at console.groq.com). Escalation keywords, FAQ matches, and the
"book an appointment" trigger are still handled without any LLM call — Groq
only answers everything else, using `Client.config` (persona, hours, FAQs) as
context. Without a key it falls back to the rule-based stub reply.

For real spoken replies, also set `TTS_PROVIDER=deepgram` (uses the same
`DEEPGRAM_API_KEY`). Audio is requested directly at 16kHz linear16, so it
streams straight to the browser with no resampling step. Without a key it
falls back to the Phase 1 tone-based TTS stub. With all three providers set,
**Agent** mode is a full STT → LLM → TTS round trip; watch the backend
console for the per-turn `stt_ms / llm_ms / tts_ms / total_ms` breakdown from
`PipelineTimer` (warns if `total_ms` exceeds the 1.5s spec target).

## Layout

```
backend/
  scripts/      create-client.mjs — provisions a business + prints its API key
  src/
    ws/           WebSocket call handler, call-slot rate limiter, audio wire-format helpers
    middleware/   auth.js — resolveApiKey (shared by REST + WS) + requireApiKey Express middleware
    services/
      stt/        SttProvider interface; echo stub + DeepgramSttProvider  (swap: whisper)
      tts/        TtsProvider interface; tone stub + DeepgramTtsProvider  (swap: piper | coqui)
      dialogue/   DialogueManager (rule-based fast paths + GroqDialogueProvider) + conversation state machine
      booking/    availability/persistence (bookingService) + multi-turn slot-filling (BookingFlow)
    models/       Client (incl. apiKey), CallSession, Booking (Mongoose)
    api/          REST routes, scoped to req.client (spec audit §4 follow-up)
    config/       env config + Mongo/Redis
    util/         logger, PipelineTimer (per-turn latency breakdown)
frontend/         landing page + "Call now" demo (vanilla JS + AudioWorklet)
                  admin.html/.js/.css — one business's config editor + transcript/booking viewer
```

## WebSocket protocol — `/call/connect`

- **Connect:** `wss://host/call/connect?apiKey=vd_...` — required; see Auth above.
- **Binary frames** both directions: mono PCM, Int16 little-endian, 16 kHz.
- **Client → server text:** `{type:"mode",value:"echo"|"agent"}`, `{type:"start"}`, `{type:"stop"}`.
- **Server → client text:** `ready`, `partial_transcript`, `transcript`,
  `agent_text`, `agent_speaking`, `interrupted`, `call_should_end`, `booking_confirmed`.

## Next steps

Phase 2 remaining: optionally add `WhisperSttProvider` (local, offline) alongside
Deepgram for a free/self-hosted option — same `SttProvider` interface, register in
`backend/src/services/stt/index.js`, select via `STT_PROVIDER=whisper`.

Phase 4 remaining: optionally add a local `PiperTtsProvider` (free, offline,
`PIPER_BIN`/`PIPER_VOICE` already in `.env.example`) alongside Deepgram Aura;
then a latency-tuning pass against the <1.5s round-trip target using the
`PipelineTimer` breakdown already logged per turn.

Phase 5 notes: `BookingFlow` (`backend/src/services/booking/bookingFlow.js`)
parses day/time with `chrono-node`, checks `businessHours` + existing
`Booking`s via `checkSlot`, and persists via `createBooking` — all keyed off
`Client.config`, nothing hardcoded per business. Booking state (`name`,
`phone`, `slotTime`, and an `active` flag) lives on `ConversationState.booking`
and is tracked independently of the turn-phase `state` field, since that
reverts to `listening` after every agent utterance.

All 6 spec phases now have a working implementation. What's left is the
"optional/pending" items called out above (Whisper + Piper adapters, a real
latency-tuning pass) plus the explicitly out-of-scope items from the spec —
Twilio/real phone numbers, multi-language, calendar sync.
