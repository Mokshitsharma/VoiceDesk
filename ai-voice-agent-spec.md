# VoiceDesk — AI Voice Receptionist for Local Businesses
### Technical Specification & Build Document (for Claude Code)

---

## 1. Overview

VoiceDesk is a real-time AI voice agent that answers phone calls (or browser-based calls at MVP stage) for local businesses — salons, clinics, small shops — handling FAQs, appointment booking, and basic queries, so the business never misses a call.

**Core value prop:** A 24/7 receptionist that costs a fraction of a human one and never misses a call.

**Differentiation from Mokshit's existing projects:** All prior projects are either logistics (Movigo), tabular ML (churn/sales), or dashboard-style tools. VoiceDesk is real-time streaming voice AI — a fundamentally different engineering discipline (latency-critical audio pipelines, conversational state machines).

---

## 2. Goals & Success Metrics

| Goal | Metric |
|---|---|
| Low latency | <1.5s round-trip from user speech end to AI response start |
| Natural conversation | Handles interruptions/barge-in gracefully |
| Task completion | Successfully books an appointment / answers FAQ without human handoff in >80% of test calls |
| Reliability | Call doesn't drop or hang on network hiccups |

---

## 3. System Architecture

```
┌──────────────┐    WebRTC/WebSocket    ┌───────────────────┐
│   Caller      │◀──────────────────────▶│   Backend Server   │
│ (Browser/     │     (audio stream)      │   (Node.js +      │
│  Phone via    │                         │   WebSocket)       │
│  Twilio)      │                         └─────────┬──────────┘
└──────────────┘                                     │
                          ┌──────────────────────────┼──────────────────────┐
                          ▼                           ▼                      ▼
                  ┌──────────────┐          ┌──────────────┐        ┌──────────────┐
                  │  STT (Speech │          │  LLM (Dialog │        │  TTS (Text-  │
                  │  to Text)    │─────────▶│  Manager +   │───────▶│  to-Speech)  │
                  │  Whisper /   │          │  Gemini/Groq)│        │  Piper/      │
                  │  Deepgram    │          │              │        │  Coqui       │
                  └──────────────┘          └──────┬───────┘        └──────────────┘
                                                     │
                                                     ▼
                                            ┌──────────────────┐
                                            │  Business Logic   │
                                            │  (booking DB,     │
                                            │   FAQ knowledge   │
                                            │   base per client) │
                                            └──────────────────┘
```

### Design principle — Dynamic / Admin-Configurable
Every business using VoiceDesk needs different behavior without code changes:
- Business-specific FAQ knowledge base → stored per-client, editable via admin panel (feeds into LLM system prompt or a lightweight RAG lookup)
- Voice/persona (tone, greeting script, language) → configurable per client
- Booking rules (business hours, slot duration, blackout dates) → configurable, not hardcoded
- Escalation rules (when to say "let me connect you to a human") → configurable keyword/intent triggers
- All client config lives in a `client_config` collection, editable via admin dashboard.

---

## 4. Tech Stack (free-tier first)

| Layer | Choice | Why |
|---|---|---|
| Real-time transport | WebRTC (browser) for MVP demo; Twilio Media Streams for real phone calls later | Start free with browser calls, add Twilio (~₹500–1000/mo) only once validated |
| STT | Whisper (open-source, self-hosted via `whisper.cpp` or `faster-whisper`) or Deepgram free tier | Free/local avoids per-minute cost during dev |
| LLM (dialogue) | Groq (Llama 3.1 8B, very fast inference — critical for latency) or Gemini 1.5 Flash | Groq's speed is a major advantage for real-time voice |
| TTS | Piper (open-source, fast, runs locally) or Coqui TTS | Free, low-latency, good enough quality for MVP |
| Backend | Node.js + WebSocket (`ws` library) | Matches existing stack, good for streaming |
| Database | MongoDB (client configs, call logs) + Redis (session/conversation state) | Matches existing stack |
| Booking storage | MongoDB, simple slots collection | No need for external calendar API at MVP |
| Deployment | Railway/Render free tier (note: may need a paid tier for WebSocket + audio processing load — budget for this once scaling) | |

---

## 5. Data Models (MongoDB collections)

```
Client {
  _id, businessName, industry, createdAt,
  config: {
    greeting, voicePersona, language,
    businessHours: { open, close, days },
    slotDurationMinutes,
    faqKnowledgeBase: [ { question, answer } ],
    escalationKeywords: []
  }
}

CallSession {
  _id, clientId, startedAt, endedAt,
  transcript: [ { speaker: "caller"|"agent", text, timestamp } ],
  outcome: "booked" | "faq_answered" | "escalated" | "abandoned"
}

Booking {
  _id, clientId, callSessionId, customerName, customerPhone,
  slotTime, status: "confirmed" | "cancelled"
}
```

---

## 6. Core Features (MVP Scope)

1. **Browser-based call demo** — a "Call now" button on a landing page that opens a WebRTC audio session with the agent (skip real telephony at MVP).
2. **Real-time STT → LLM → TTS pipeline** — full conversational loop with interruption handling (barge-in: if caller speaks while agent is talking, agent stops).
3. **FAQ answering** — agent answers from the client's configured FAQ knowledge base.
4. **Appointment booking flow** — agent asks for name, preferred time, checks availability against `businessHours` + existing `Booking`s, confirms slot.
5. **Call transcript logging** — every call saved with full transcript for the business owner to review.
6. **Admin panel** — client can edit greeting, FAQs, business hours, escalation keywords without any code change.
7. **Escalation handling** — if caller says something matching escalation keywords ("emergency", "speak to a human"), agent gracefully ends with a message like "I'll have someone call you back."

### Explicitly out of scope for MVP
- Real phone number/Twilio integration (add after browser demo validates the conversation quality)
- Multi-language support beyond one language at a time
- Calendar sync (Google Calendar etc.) — use internal booking DB first

---

## 7. API / Events (WebSocket-based)

```
WS  /call/connect                 — establish audio session
    → client sends audio chunks
    ← server sends: partial_transcript, agent_speaking (audio chunks), agent_text

POST /api/clients                 — create client business profile
PATCH /api/clients/:id/config     — update dynamic config (FAQs, hours, persona)
GET  /api/clients/:id/calls       — list call sessions + transcripts
GET  /api/clients/:id/bookings    — list bookings
```

---

## 8. Suggested Folder Structure

```
voicedesk/
├── backend/
│   ├── src/
│   │   ├── ws/                   (WebSocket handlers, audio streaming)
│   │   ├── services/
│   │   │   ├── stt/              (Whisper wrapper)
│   │   │   ├── tts/              (Piper wrapper)
│   │   │   ├── dialogue/         (LLM prompt + conversation state machine)
│   │   │   └── booking/
│   │   ├── models/
│   │   └── config/
│   └── package.json
├── frontend/                     (landing page + admin panel + "call now" demo)
└── docs/
```

---

## 9. Build Phases

| Phase | Scope | Est. Time |
|---|---|---|
| 1 | WebRTC/WebSocket audio streaming skeleton (just echo audio back first, no AI) | 3 days |
| 2 | Integrate STT (get live transcripts working) | 2 days |
| 3 | Integrate LLM dialogue manager + conversation state | 3 days |
| 4 | Integrate TTS + full round-trip loop, tune latency | 3 days |
| 5 | Booking flow + FAQ knowledge base logic | 3 days |
| 6 | Admin panel (dynamic config) + call transcript viewer | 3 days |
| **Total** | | **~3–4 weeks** |

---

## 10. Instructions for Claude Code

1. Build and test the raw audio pipeline FIRST — get browser mic audio streaming to backend and back (even just an echo) before adding any AI. This validates the hardest infra piece early.
2. Keep STT, LLM, and TTS as swappable service interfaces (`SttProvider`, `TtsProvider`) — do not hardcode a single vendor, since latency/quality tuning will likely require swapping providers during dev.
3. Latency is the #1 risk. Log timestamps at each pipeline stage (audio received → STT done → LLM response → TTS start) so bottlenecks are visible immediately.
4. Implement barge-in (interrupt handling) early — it's core to feeling "real" and is hard to bolt on later.
5. All client-specific behavior (FAQs, hours, persona, escalation keywords) must be read from `Client.config` at runtime — never hardcoded per business.
6. Use Groq for the LLM step specifically for its inference speed — this matters more here than for RAG/finance projects.
7. Test with real conversational edge cases: silence, mumbling, caller cutting off mid-sentence, background noise.

---

## 11. Prerequisites / Setup Checklist

- [ ] Node.js 18+
- [ ] MongoDB + Redis (local via Docker)
- [ ] Groq API key (free)
- [ ] Whisper/faster-whisper set up locally (or Deepgram free tier key)
- [ ] Piper TTS installed locally
- [ ] Basic comfort with WebSockets/async audio streams

---

## 12. Future Roadmap (post-MVP)

- Twilio integration for real phone numbers
- Multi-language support
- Calendar sync (Google Calendar / Outlook)
- Analytics dashboard (call volume, booking conversion rate)
- SMS confirmation after booking (Twilio SMS)
