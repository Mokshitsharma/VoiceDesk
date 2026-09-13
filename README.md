# VoiceDesk

Real-time AI voice receptionist for local businesses. Browser call → WebSocket
audio pipeline → STT → dialogue → TTS, with barge-in. See
[`ai-voice-agent-spec.md`](./ai-voice-agent-spec.md) for the full spec.

## Status — all 6 phases built (MVP scope complete)

| Phase | Scope | State |
|---|---|---|
| **1** | WebRTC/WebSocket audio streaming skeleton (echo, no AI) | ✅ done |
| **2** | Integrate STT (live transcripts) | ✅ `DeepgramSttProvider` (streaming WS, interim + final transcripts); Whisper adapter still pending |
| **3** | LLM dialogue manager + conversation state | ✅ `GroqDialogueProvider` (Llama 3.1 8B) behind escalation/FAQ/booking fast paths; conversation state machine already in place |
| **4** | TTS + full round-trip, latency tuning | ✅ `DeepgramTtsProvider` (Aura, streaming, 16kHz native — no resample); `PipelineTimer` breakdown in place; Piper adapter + latency tuning pass still pending |
| **5** | Booking flow + FAQ knowledge base | ✅ `BookingFlow` — multi-turn name → phone → day/time slot-filling against `businessHours`/existing bookings, with confirm/cancel; FAQ lookup already in place since Phase 1 |
| **6** | Admin panel + transcript viewer | ✅ `frontend/admin.html` — create/select a client, edit greeting/persona/hours/FAQs/escalation keywords, browse call transcripts and bookings |

Phase 1 validates the hardest infra piece — browser mic → backend → browser
playback — with zero AI in the loop (spec §10.1). The AI phases slot into the
provider interfaces (`SttProvider`, `TtsProvider`, `DialogueManager`) without
touching the call pipeline.

## Run the Phase 1 demo

```bash
cd backend
cp .env.example .env      # defaults are fine for the echo demo
npm install
npm run dev
```

Open <http://localhost:3000>, pick **Phase 1 · echo**, click **Call now**,
allow the mic (use headphones). You should hear your own voice streamed back
through the server. Switch the dropdown to **Agent** to exercise the
STT-stub → dialogue-stub → TTS-tone loop and watch the latency breakdown log in
the backend console.

MongoDB and Redis are **optional** for Phase 1 — the server logs a warning and
runs without them. Set `MONGODB_URI` / `REDIS_URL` in `.env` to enable call-log
persistence and the `/api/clients` routes (needed for the admin panel — see below).

## Admin panel

Open <http://localhost:3000/admin.html> (or the "Admin panel" link on the demo
page) to create a business client, edit its greeting/persona/hours/FAQ
knowledge base/escalation keywords, and browse its recent call transcripts and
bookings. Requires MongoDB (`MONGODB_URI` in `.env`) — without it the panel
shows a warning banner, since `Client`/`CallSession`/`Booking` are all Mongo
collections.

To actually see calls/bookings show up: pick the client in the **Client**
dropdown on the call demo page before clicking **Call now** — that's what
links the call to the business (`?clientId=` on the WebSocket connection) so
its transcript and any confirmed booking get saved. Calls made with no client
selected still work but aren't persisted (matches Phase 1 behavior).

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
  src/
    ws/           WebSocket call handler + audio wire-format helpers
    services/
      stt/        SttProvider interface; echo stub + DeepgramSttProvider  (swap: whisper)
      tts/        TtsProvider interface; tone stub + DeepgramTtsProvider  (swap: piper | coqui)
      dialogue/   DialogueManager (rule-based fast paths + GroqDialogueProvider) + conversation state machine
      booking/    availability/persistence (bookingService) + multi-turn slot-filling (BookingFlow)
    models/       Client, CallSession, Booking (Mongoose)
    api/          REST routes from spec §7
    config/       env config + optional Mongo/Redis
    util/         logger, PipelineTimer (per-turn latency breakdown)
frontend/         landing page + "Call now" demo (vanilla JS + AudioWorklet)
                  admin.html/.js/.css — client config editor + transcript/booking viewer
```

## WebSocket protocol — `/call/connect`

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
