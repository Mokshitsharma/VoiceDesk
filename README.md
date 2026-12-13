# VoiceDesk: a voice agent that bargains like a wholesaler

Live demo: **[DEMO LINK — add after deploying]**

## The problem

An Indian wholesale shop (kirana / FMCG distributor) gets dozens of calls a day that go: "Chawal ka kya
rate hai? 20 bori chahiye. 1250 mein do na." The owner haggles on every one of them, in Hindi, English or
a mix of both, and the price they finally agree depends on mood and memory. A voice bot could take these
calls, but a bot that lets an LLM pick prices will sooner or later agree to sell below cost.

VoiceDesk is a live, public demo of a phone-style bargaining agent for a fictional Indore wholesaler. You
call it from the browser and haggle by voice. A **deterministic negotiation engine** decides every action
and every rupee; the LLM only turns that decision into a natural sentence, and a **floor guard** checks
the sentence before it is spoken.

## How it works

```
 browser mic ── 16 kHz Int16 PCM over WebSocket ──▶ CallHandler (VAD, barge-in, time limit)
                                                        │
                                   Sarvam saaras:v4 realtime STT (hi-IN, codemix)
                                                        │ transcript
                                                        ▼
                    DialogueManager ── escalation keyword? ──▶ "owner will call back", end call
                        │           ── prompt injection?  ──▶ fixed reply
                        │           ── name / phone?      ──▶ returning-customer lookup (MongoDB)
                        │           ── FAQ match?          ──▶ stored answer
                        ▼
              rule parser (product, qty, offer, intent; Hindi/English number words)
                        │   └─ LLM JSON extraction only if the rules cannot tell
                        ▼
              NegotiationEngine ── action + exact price (never below floor)
                        │
              sarvam-105b phrases it (1-2 sentences, caller's language register)
                        │
              floor guard: every number in the reply checked ── fail ──▶ fixed template
                        │
              Sarvam Bulbul v4 Flash TTS (16 kHz linear16) ──▶ browser speaker
                        │
              call end ──▶ CallSession + one Deal per product + Customer update (MongoDB)
```

One Node.js process (Express + `ws`) serves the static pages in `frontend/`, the REST API and the
`/call/connect` WebSocket. MongoDB holds businesses, calls, deals and customers. Redis is optional.

### The negotiation engine

`backend/src/services/negotiation/NegotiationEngine.js` keeps state per product for one call: quantity
asked, buyer offers, our last offer, concession round, and whether the final offer was made. Each buyer
turn produces exactly one action with an exact per-unit price:

| Action | When |
|---|---|
| `quote` | first price for this product and quantity (selling price, or the bulk-tier price for that qty) |
| `counter` | buyer pushes or offers less: one concession step; steps shrink geometrically toward the floor |
| `hold` | lowball offer (under 80% of the floor), or rounding leaves no smaller step: price unchanged; the third lowball on a product ends in `walk_away_ok` |
| `accept` | buyer's offer is at or above what we would concede to next, or the buyer agrees to our price |
| `final_offer` | rounds run out (`maxRounds`) or the buyer walks: one last price, still at or above the floor |
| `walk_away_ok` | after the final offer: we will not go lower, the buyer may leave |
| `clarify` | no product known yet: ask what and how much (no price) |

Bulk tiers are a lever: below a product's first tier, the floor is that tier's price, so a small buyer
never gets the bulk rate, and the agent adds "take 10 and I can do ₹X" when that tier beats its current
price. Prices are rounded to steps a seller would say (₹10 from ₹1000, ₹5 from ₹200, ₹1 from ₹20).
Settings per business (`Client.config.negotiation`): `maxRounds` (default 4), `concessionStyle`
(`slow` | `normal`), `openingMarginPct` (opening quote above list price, capped at MRP), `allowFinalOffer`.

### How the floor guard works

The LLM is told the one price it may say. That is not trusted. `negotiation/guard.js`:

1. removes the product's own name from the reply (so "carton of 96" is not read as ₹96);
2. pulls out every number, digits and spoken words alike ("₹480", "1,200", "chaar sau assi", "पाँच सौ");
3. rejects the reply if any number in a price position (₹, rupaye, "mein", "per") is below the floor or is
   not one of the decided prices (per-unit price, the lot total, a bulk-tier hint); if any other number is
   not an allowed quantity; or if the decided price is missing;
4. on rejection, speaks a fixed template for the same decision in the caller's language instead.

The engine itself is checked by a property-style test: 5,000 random negotiations (random settings,
products, quantities, offers and intents; over 20,000 decisions) in which no decision or deal goes below
the floor (`backend/test/negotiation.test.js`).

### Languages

`negotiation/language.js` classifies each caller turn as Hindi (Devanagari), English or Hinglish
(romanised Hindi, or a mix), and the reply mirrors it: Devanagari Hindi, English, or romanised Hinglish.
TTS uses `en-IN` for English and `hi-IN` for the other two, with a speaker per register
(`SARVAM_TTS_SPEAKER_*`). The number parser reads digits, `₹` / `Rs` / `/-`, Devanagari digits, romanised
Hindi 1–99 plus sau / hazaar / lakh and dedh / dhai / saade / sava / paune, English number words, and a
Devanagari subset (1–20, the tens, common fives). Words that double as numbers ("de **do**", "**ek**
baat", "**saath** mein") count only before a multiplier, unit or currency word.

### Customers and deals

A caller who gives a name ("Ramesh bol raha hoon", "mera naam…", "this is…") or a 10-digit mobile number
is looked up once per call (phone first, then name), and a returning buyer is welcomed with their last
purchase. At call end the server writes one `Deal` per product discussed (`closed` / `lost` /
`escalated`, final price, floor at that quantity, rounds) and creates or updates the `Customer` (last 10
purchases, typical quantity = median).

## Negotiation eval (text only, no voice cost)

`npm run eval:mock` runs 60 scripted buyer personas (9 archetypes: hard bargainer, polite, bulk buyer,
walks away, Hindi, English, Hinglish, lowballer, asks below cost; across the 20 demo products) through
the real engine, dialogue manager and guard. `npm run eval` does the same with sarvam-105b phrasing every
reply (uses Sarvam credits; falls back to the mock when `SARVAM_API_KEY` is unset). Results are written
to [`backend/eval/results.md`](backend/eval/results.md).

Latest run, **mock LLM** (it phrases the decided price, and 1 reply in 8 deliberately names a price below
the floor to exercise the guard):

| Metric | Value |
|---|---|
| Personas | 60 |
| Close rate | 78.3% (47/60) |
| Avg final price above floor (closed deals) | ₹19.1 per unit, 1.12% |
| Floor violations (replies + deals) | **0** |
| Avg concession rounds | 1.83 |
| LLM replies replaced by the guard | 31 of 255 LLM calls |
| Avg LLM latency | not measured (mock) |

The buyers are scripted bots, so these numbers describe the engine against those bots, not against real
people. A run with the real sarvam-105b has not been recorded yet.

## Security for a public demo

The call page is public and calls cost Sarvam credits, so:

- **Admin REST needs a per-business API key.** Every `/api/clients/*` route goes through
  `middleware/auth.js#requireApiKey` (`x-api-key` header) and reads/writes only `req.client`, never an id
  from the URL. Keys (`vd_…`) are generated server-side; there is no create endpoint. Provision with
  `npm run seed:client -- "Name"` (`scripts/create-client.mjs`) or `npm run seed:demo`.
- **WebSocket auth is the first message**, never the URL: `{"type":"auth","apiKey":"vd_..."}` for a
  business, or `{"type":"auth","demo":true}` from the public page, which reaches only the one client
  flagged `isPublicDemo`. Anything else first, or nothing within `WS_AUTH_TIMEOUT_MS`, closes with `4401`.
  `GET /demo-config` never returns a key.
- **Origin check:** the browser `Origin` must be same-origin or listed in `ALLOWED_ORIGINS`, else the
  upgrade gets `403`.
- **Demo caps** (env-configurable) are checked before any STT/TTS/LLM work starts; a refused call closes
  with `4429` after an `{type:"error", limit}` message the page shows:
  - `DEMO_MAX_CALL_SECONDS=120`: the agent says goodbye and hangs up;
  - `DEMO_MAX_CONCURRENT_CALLS=2`: counts every live call on the server;
  - `DEMO_CALLS_PER_IP_PER_HOUR=3`: caller IP from `X-Forwarded-For` behind `TRUST_PROXY` hops;
  - `DAILY_VOICE_MINUTES_CAP=15`: each call reserves its maximum length up front and refunds the unused
    part, so concurrent calls cannot overshoot; once it is used up the page shows "Demo limit reached
    for today" with the `DEMO_VIDEO_URL` link.

  Counters live in Redis when `REDIS_URL` is set, otherwise in MongoDB (so a sleeping Render instance does
  not reset the day's budget), otherwise in memory.
- Keyed calls keep the older caps: `MAX_CONCURRENT_CALLS` (20), `MAX_CONCURRENT_CALLS_PER_IP` (3),
  `MAX_CALLS_PER_IP_PER_MIN` (6), `MAX_CONCURRENT_CALLS_PER_CLIENT` (5). REST is limited per business
  (`CLIENT_RATE_LIMIT_MAX`, 60/min).
- `app.set('trust proxy', TRUST_PROXY)` (default 1, for Render).

More in [`SECURITY.md`](SECURITY.md).

## Run it locally

```bash
cd backend
cp .env.example .env        # set SARVAM_API_KEY for real voice; without it: echo STT/TTS + template replies
npm install
npm run start:demo          # no MONGODB_URI -> in-memory MongoDB, demo wholesaler seeded, admin key printed
```

Open <http://localhost:3000>, press **Call now**, allow the mic (headphones help), and try "Chawal ka
rate kya hai, 20 bori chahiye", then offer less. With a real MongoDB: set `MONGODB_URI`, run
`npm run seed:demo` once (it prints the demo business's admin key), then `npm start`.

Admin panel: <http://localhost:3000/admin.html>, paste the business's key. Tabs: **Products** (add / edit /
delete, all price fields, bulk tiers as `10@2300, 50@2260`, validated server-side), **Negotiation & voice**
(the settings above, greeting, persona, default language, escalation keywords, FAQ), **Deals** (with
margin above floor), **Customers** (with editable notes), **Calls** (transcripts).

## Deploy on Render (free)

1. Create a free MongoDB Atlas cluster and copy its connection string.
2. From `backend/`, run `MONGODB_URI="<atlas uri>" npm run seed:demo` once and keep the printed admin key.
3. In the Sarvam dashboard, check your credit balance and set an alert or limit.
4. Render → New → Blueprint → this repo. `render.yaml` creates one free Node web service with
   `rootDir: backend`, `npm install`, `npm start` and health check `/healthz`.
5. Fill in the `sync: false` values: `SARVAM_API_KEY`, `MONGODB_URI`, and optionally `DEMO_VIDEO_URL`,
   `ALLOWED_ORIGINS`, `METRICS_TOKEN`. Providers and caps are already set in `render.yaml`.
6. Put the service URL at the top of this README.

The free instance sleeps after 15 idle minutes, and the first visit after that takes about a minute; the
call page says "Waking up the server…" whenever the server takes more than 3 s to answer. The page picks
`ws://` or `wss://` from the page's protocol.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port (Render sets it) |
| `MONGODB_URI` | – | required for calls and admin (`start:demo` starts an in-memory one) |
| `REDIS_URL` | – | optional: config-cache invalidation across instances, demo counters |
| `STT_PROVIDER` / `TTS_PROVIDER` | `echo` | `sarvam` \| `deepgram` \| `echo` |
| `DIALOGUE_PROVIDER` | `stub` | `sarvam` \| `groq` \| `stub` (templates only) |
| `SARVAM_API_KEY` | – | Sarvam key (STT, TTS, LLM) |
| `SARVAM_STT_MODEL` / `_LANGUAGE` / `_MODE` | `saaras:v4` / `hi-IN` / `codemix` | realtime STT |
| `SARVAM_TTS_MODEL` | `bulbul:v4-flash` | TTS model |
| `SARVAM_TTS_SPEAKER_EN` / `_HI` / `_HINGLISH` | `simran_en_customer` / `shubh_enhi_ads` / `shubh_enhi_ads` | voice per reply language |
| `SARVAM_TTS_PACE` | 1.1 | speaking pace |
| `SARVAM_LLM_MODEL` / `SARVAM_LLM_TIMEOUT_MS` | `sarvam-105b` / 8000 | phrasing + extraction LLM |
| `GROQ_API_KEY`, `GROQ_MODEL`, `DEEPGRAM_*` | – | fallback providers |
| `TRUST_PROXY` | 1 | proxy hops in front; 0 with no proxy |
| `ALLOWED_ORIGINS` | – | extra browser origins for WS + CORS |
| `WS_AUTH_TIMEOUT_MS` | 5000 | time allowed for the auth message |
| `DEMO_MAX_CALL_SECONDS` | 120 | demo call length |
| `DEMO_MAX_CONCURRENT_CALLS` | 2 | live calls allowed when a demo call starts |
| `DEMO_CALLS_PER_IP_PER_HOUR` | 3 | demo calls per caller IP per hour |
| `DAILY_VOICE_MINUTES_CAP` | 15 | demo voice minutes per UTC day |
| `DEMO_VIDEO_URL` | – | link shown when the daily cap is reached |
| `MAX_CONCURRENT_CALLS`, `…_PER_IP`, `…_PER_CLIENT`, `MAX_CALLS_PER_IP_PER_MIN` | 20, 3, 5, 6 | keyed-call caps |
| `CLIENT_RATE_LIMIT_MAX` / `_WINDOW_MS` | 60 / 60000 | REST limit per business |
| `AI_DISCLOSURE` | English sentence | spoken before every greeting |
| `METRICS_TOKEN` | – | bearer token for `/metrics` (open if unset) |
| `RETENTION_DAYS` | 30 | TTL for stored calls and turns |

Full list with comments: [`backend/.env.example`](backend/.env.example).

## Interfaces

**WebSocket `/call/connect`**: binary frames both ways are mono Int16LE PCM at 16 kHz. Client → server
text: the auth message (first), `{type:"mode",value:"agent"|"echo"}`, `{type:"start"}`, `{type:"stop"}`.
Server → client: `ready` (with the AI/recording `disclosure`), `partial_transcript`, `transcript`,
`agent_text` (its `intent` is the engine action), `negotiation` (`action`, `product`, `unit`, `qty`,
`price`), `agent_speaking`, `interrupted`, `call_should_end` (`reason`: `escalated`, `demo_time_limit`,
`max_duration`, `turn_limit`, `stt_error`, `stt_unavailable`, `server_shutdown`), `error` (`code`,
`reason`, optional `limit`: `daily_limit` | `busy` | `ip_limit`). Close codes: `4401` auth failed, `4429`
over a cap, `4503` auth lookup unavailable, `1009` frame too large. Limits: 64 KB per message, 32 KB per
audio frame, 100 audio frames/s, 200 turns, 15 minutes per keyed call (120 s for demo calls).

**REST** (all need `x-api-key`): `GET /api/clients/me`, `PATCH /api/clients/me/config` (`greeting`,
`voicePersona`, `language`, `products`, `negotiation`, `faqKnowledgeBase`, `escalationKeywords`),
`GET /me/calls`, `GET /me/deals`, `GET /me/customers`, `PATCH /me/customers/:id` (`name`, `phone`,
`notes`), `GET /me/analytics`. Public: `GET /demo-config`, `/healthz`, `/readyz`, `/metrics`.

## Tests

```bash
cd backend
npm test             # 65 tests, offline: mock STT/TTS/LLM, mongodb-memory-server, no keys
npm run coverage     # c8 thresholds: lines 80, functions 75, branches 70
npm run lint
```

Covered: the number parser (Hindi / English / Hinglish / Devanagari), buyer-turn parsing, language
detection, the engine (including the 5,000-negotiation floor property test), the floor guard and its
templates, the LLM extraction fallback, Sarvam STT/TTS wire format against a fake socket, Sarvam/Groq chat
requests, demo caps and the daily budget, WS and REST auth, tenant isolation, product validation,
customer and deal persistence, barge-in, backpressure and the demo time limit. CI runs lint, coverage,
`npm audit` and gitleaks (`.github/workflows/ci.yml`).

## Layout

```
backend/
  scripts/   create-client.mjs, seed-demo.mjs, demo-start.mjs, eval-negotiation.mjs
  eval/      results.md (negotiation eval), loadtest.mjs + lib.mjs (WebSocket load test)
  src/
    ws/          CallHandler, demo limiter, call-slot limiter, audio helpers
    middleware/  auth.js: API-key resolution (REST + WS) and requireApiKey
    services/
      negotiation/  NegotiationEngine, pricing, parser, numbers, language, guard, phrasing
      dialogue/     DialogueManager; Sarvam + Groq chat providers; conversation state
      stt/ tts/     Sarvam (primary), Deepgram (fallback), echo stubs; provider interfaces
      calls/        post-call persistence queue (calls, deals, customers)
    models/       Client (products, negotiation, isPublicDemo, apiKey), CallSession, Deal, Customer
    demo/         seed data: 20-product Indore wholesaler
    api/          REST routes scoped to req.client
frontend/      Vite + TypeScript page (index.html call page, how.html, src/), built to dist/; public/ has the admin panel and AudioWorklet
render.yaml    Render free blueprint
bargain/       an earlier Python (FastAPI) prototype of the same idea; not used by this service or the Render deploy
```

## Limits and what is not verified

- **Not yet run against the live Sarvam APIs.** The STT/TTS/LLM request shapes follow docs.sarvam.ai and
  are tested against fakes. Three details the docs do not spell out are handled defensively: the raw JSON
  of realtime STT `transcript.*` events (text read from `text` or `data.text`), whether `linear16` TTS audio
  ever carries a WAV header (stripped if present), and the exact bulbul:v4-flash speaker ids (the defaults
  are the docs' examples; set `SARVAM_TTS_SPEAKER_*` from the voices page).
- Hinglish replies are written in Roman script and spoken with `hi-IN`; how natural Bulbul sounds on them
  has not been checked by ear.
- The rule parser is keyword-based: unusual phrasing falls back to the LLM extractor or a clarifying
  question. Devanagari number words beyond the listed subset are not parsed (digits are).
- Eval buyers are scripted bots, and eval latency comes from a mock.
- Per-IP caps are easy to dodge with many IPs; the concurrency cap and the daily budget are the real ceiling.
- One instance; keyed-call caps are per process.
- [`docs/architecture.md`](docs/architecture.md) and the ADRs describe the earlier receptionist version;
  their pipeline, auth and caching parts still apply.

## Load test

`npm run loadtest` drives concurrent keyed calls over loopback WebSockets with mock providers. It measures
session overhead and the call-admission cap, not provider latency.

<!-- LOADTEST:START -->
Run `20261212-052746-loadtest` (`cd backend && npm run loadtest`). In-process server, loopback WebSockets, mock providers:
this measures session overhead and the 20-call admission limit, not real provider latency.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
| 10 | 10 | 0 | 0 | 50 | 23.6 [23.5, 23.7] | 45.8 [45.5, 46.4] | 0.2 |
| 20 | 20 | 0 | 0 | 100 | 32.2 [31.9, 32.7] | 47.1 [46.9, 47.5] | 0.2 |
| 25 | 20 | 5 | 0 | 100 | 30.7 [30.7, 30.8] | 32.1 [32.1, 32.2] | 0.2 |
| 30 | 20 | 10 | 0 | 100 | 31.3 [31.2, 31.3] | 31.8 [31.8, 31.8] | 0.2 |
<!-- LOADTEST:END -->
