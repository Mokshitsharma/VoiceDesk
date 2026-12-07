<!-- readme-refresh 2026-11 -->
<div align="center">

# 📞 VoiceDesk

**A real-time AI voice receptionist for local businesses**

<img src="https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black" alt="JavaScript" /> <img src="https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js" /> <img src="https://img.shields.io/badge/Express-000000?style=for-the-badge&logo=express&logoColor=white" alt="Express" /> <img src="https://img.shields.io/badge/MongoDB-47A248?style=for-the-badge&logo=mongodb&logoColor=white" alt="MongoDB" /> <img src="https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white" alt="Redis" /> <img src="https://img.shields.io/badge/WebSocket-0B1628?style=for-the-badge" alt="WebSocket" />

</div>

## Problem statement

Small clinics, salons and shops in India miss calls when the owner is busy, and each missed call can be a lost
booking. A human receptionist is too expensive for them, and IVR menus frustrate callers.

## Solution

VoiceDesk is an AI voice receptionist. A caller talks to it in the browser; it answers FAQs, books
appointments against the business hours, and hands over to a person when the caller asks for one. Each
business configures its own greeting, persona, hours, FAQs and escalation words in an admin panel.

## ✨ Highlights

- Natural phone-style conversation; callers can interrupt mid-sentence
- Answers FAQs from each business's own data
- Books appointments from natural-language dates ("next Tuesday at 4")
- Detects when to hand off to a human; multi-tenant admin console

<!-- body -->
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
anonymous calls). Redis is optional: when `REDIS_URL` is set it carries
cross-instance cache invalidation for business config. Point `MONGODB_URI` at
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
- **WebSocket** (`/call/connect`): the key goes in the **first message**,
  `{"type":"auth","apiKey":"vd_..."}`, never in the URL (URLs end up in proxy
  logs). The browser `Origin` must be same-origin or listed in
  `ALLOWED_ORIGINS`, else the upgrade gets `403`. A wrong key, any other first
  message, or no auth within `WS_AUTH_TIMEOUT_MS` closes the socket with
  `4401`; `CallHandler` never sees it. See `docs/adr/0006-first-message-websocket-auth.md`.
- **Rate limits**, all configurable via env (see `.env.example`): a per-client
  REST limit (`CLIENT_RATE_LIMIT_MAX`, default 60/min), and three independent
  caps on concurrent calls — global, per-IP (defense-in-depth), and per-client
  (`MAX_CONCURRENT_CALLS_PER_CLIENT`, default 5, the primary one now that
  every call is authenticated). Rejected calls are closed with code `4429`
  right after auth, before any STT/TTS/LLM cost is incurred.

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

## Architecture

```
Browser mic -> WebSocket (/call/connect, binary audio + JSON) -> call pipeline
  -> STT (Deepgram streaming) -> dialogue manager (FAQ / booking fast paths, Groq LLM)
  -> TTS (Deepgram Aura, streaming) -> browser playback, with barge-in
Express API + MongoDB (clients, calls, bookings) + Redis (rate limits) ; admin panel in frontend/
```

## Tech stack

JavaScript, Node.js, Express, WebSocket, MongoDB, Redis, Deepgram (STT and TTS), Groq LLM.


## WebSocket protocol — `/call/connect`

- **Connect:** `wss://host/call/connect`, then send `{type:"auth",apiKey:"vd_..."}` first; see Auth above.
- **Binary frames** both directions: mono PCM, Int16 little-endian, 16 kHz.
- **Client → server text:** `{type:"mode",value:"echo"|"agent"}`, `{type:"start"}`, `{type:"stop"}`.
- **Server → client text:** `ready` (includes the AI/recording `disclosure`), `partial_transcript`, `transcript`,
  `agent_text`, `agent_speaking`, `interrupted`, `call_should_end`, `booking_confirmed`, `error`.
- **Close codes:** `4401` auth failed, `4429` over capacity, `4503` auth lookup unavailable, `1009` frame too large.
- **Limits:** 64 KB per message, 32 KB per audio frame, 100 audio frames/s, 200 turns, 15 minutes per call.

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

## Hardening (2026-10)

- Tests run offline with mock STT/TTS/LLM and an in-memory MongoDB, no API keys:
  `cd backend && npm test` (or `npm run coverage`). CI: `.github/workflows/ci.yml`.
- Security model and the test covering each risk: [`SECURITY.md`](SECURITY.md).
- Architecture, latency budget, failure modes, cost estimate: [`docs/architecture.md`](docs/architecture.md);
  decisions in [`docs/adr/`](docs/adr/). AWS Terraform in [`infra/`](infra/) (validated, never applied).
- `make eval` and `make loadtest` regenerate the two blocks below from saved runs in `results/`.
  All latencies below come from **mock providers**: they measure pipeline overhead only, not real
  Deepgram/Groq latency, so they say nothing about meeting the 1.5 s budget on real calls.

## Measured results

<!-- RESULTS:START -->
Run `20261027-113607-offline-eval` (`cd backend && npm run eval`). Synthetic data, mock providers; see
[report](results/runs/20261027-113607-offline-eval/report.md) for confusion matrix, per-stage latency and limitations.

| Metric | n | Value [95% CI] |
|---|---|---|
| Intent accuracy (4-way) | 160 | 0.594 [0.519, 0.669] |
| faq precision / recall | 50 | 0.717 [0.583, 0.844] / 0.660 [0.525, 0.791] |
| booking precision / recall | 45 | 0.929 [0.818, 1.000] / 0.578 [0.429, 0.723] |
| escalation precision / recall | 35 | 1.000 [1.000, 1.000] / 0.371 [0.212, 0.538] |
| other precision / recall | 30 | 0.315 [0.209, 0.425] / 0.767 [0.606, 0.912] |
| Escalation recall (exact CP) | 35 | 0.371 [0.215, 0.551] |
| Escalation precision (exact CP) | 13 | 1.000 [0.753, 1.000] |
| Booking success (valid requests) | 40 | 0.750 [0.625, 0.875] |
| Zero-LLM fast-path share (labelled set) | 160 | 0.556 [0.475, 0.631] |
| Pipeline overhead total p50 / p95 / p99 ms (mock providers) | 220 | 0.18 [0.18, 0.19] / 0.46 [0.37, 0.53] / 1.86 [0.53, 3.10] |
| Turns within 1500 ms budget (mock providers, exact CP) | 220 | 1.000 [0.983, 1.000] |
| Zero-LLM fast-path share (scripted turns) | 220 | 0.423 [0.345, 0.505] |
<!-- RESULTS:END -->

## Load test

Run-to-run spread: two saved runs (`20261026-161849-loadtest`, `20261027-113716-loadtest`) gave RTT p95 at
20 calls of 82.5 ms and 107.0 ms; both admitted exactly 20 calls with 0 errors at every level. Calls in one
level move almost in lockstep, so the bootstrap intervals understate run-to-run variation.

<!-- LOADTEST:START -->
Run `20261027-113716-loadtest` (`cd backend && npm run loadtest`). In-process server, loopback WebSockets, mock providers:
this measures session overhead and the 20-call admission limit, not real provider latency.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
| 10 | 10 | 0 | 0 | 50 | 90.6 [89.6, 91.6] | 153.4 [153.2, 153.4] | 1.1 |
| 20 | 20 | 0 | 0 | 100 | 88.4 [88.0, 88.4] | 107.0 [106.5, 107.2] | 0.5 |
| 25 | 20 | 5 | 0 | 100 | 60.8 [60.4, 60.9] | 134.3 [134.3, 136.1] | 0.5 |
| 30 | 20 | 10 | 0 | 100 | 77.4 [77.3, 77.4] | 142.3 [142.2, 142.3] | 0.6 |
<!-- LOADTEST:END -->

---

<div align="center"><sub>Built by <a href="https://github.com/Mokshitsharma">Mokshit Sharma</a> · <a href="https://mokshitsharma27.vercel.app/">Portfolio</a> · <a href="https://www.linkedin.com/in/mokshit-sharma-75b5ab305">LinkedIn</a></sub></div>

<!-- 8-layer -->
