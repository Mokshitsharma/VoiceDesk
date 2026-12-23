# VoiceDesk: a voice agent that bargains like a wholesaler

Call a shop from your browser and haggle over the price, in English: T-Mart, a fictional store with
staples by the bag, packaged goods and electronics. Then play the seller and change a price mid-call.
The site has a product landing page (`/`) and an app (`/app.html`) with three sections: Live call,
Catalog and prices, and Call history.

**The live demo is English only.** The demo store sets `englishOnly: true` (`backend/src/demo/shops.js`): replies,
speech-to-text hints and number parsing are English. The Hindi and Hinglish code below is kept; remove
the flag to turn it back on.

**[`bargain/`](bargain/) is a separate, older prototype** in Python with its own catalogue and tests. The live
demo does not use it, and nothing below describes it.

Fixed rules decide every rupee; an LLM only says it; a guard checks every sentence before it is spoken.

Live demo: **[voicedesk-vv03.onrender.com](https://voicedesk-vv03.onrender.com)** · Demo video (58 s, 9:16): **[English](docs/media/voicedesk_trial_en.mp4)** · **[Hindi](docs/media/voicedesk_trial_hi.mp4)**

<p align="center">
  <a href="docs/media/voicedesk_trial_en.mp4"><img src="docs/media/voicedesk_trial_cover.jpg" alt="VoiceDesk demo video: tap to play" width="300"></a>
  <br>
  <sub>Tap to play (58 s): the problem, VoiceDesk, a real bargaining call, and what it does. <a href="docs/media/voicedesk_trial_hi.mp4">Hindi version</a>.</sub>
</p>

![A call: the offers so far, with the Behind the scenes panel](docs/screenshot-call.png)
<!-- Replace with a GIF of a real call once recorded. -->

## The problem

An Indian wholesale shop (kirana / FMCG distributor) gets dozens of calls a day that go: "Chawal ka kya
rate hai? 20 bori chahiye. 1250 mein do na." The owner haggles on every one of them, in Hindi, English or
a mix of both, and the price they finally agree depends on mood and memory. A voice bot could take these
calls, but a bot that lets an LLM pick prices will sooner or later agree to sell below cost.

VoiceDesk is a public demo of a phone-style bargaining agent for a fictional Indore wholesaler. A
**deterministic negotiation engine** decides every action and every price, never below the seller's
floor. The LLM only turns that decision into one or two natural sentences, and a **guard** rejects any
sentence that names another price, promises something, or talks about delivery, credit or payment.

## Why this stack: Groq's free tier and the browser's voice

The whole demo runs for ₹0:

- **Speech to text:** Groq Whisper (`whisper-large-v3-turbo`), one request per utterance (the server
  detects the end of speech). Whisper's language detection is mapped to Hindi / English, Urdu → Hindi.
- **LLM:** Groq chat completions, `openai/gpt-oss-20b` live (reasoning effort low, reasoning hidden),
  streamed token by token. Quotes, greetings and other fixed lines use no LLM at all.
- **Voice:** Microsoft Edge's free read-aloud voice `en-IN-NeerjaNeural` (no key). The server streams the
  reply sentence by sentence and makes one MP3 per sentence in a mood picked from the turn: smile for a
  deal, soft (almost a whisper) for an apology, firm for a final price. Moods are speed, pitch and volume
  only: Edge refuses speaking styles. The endpoint is unofficial, so any sentence whose MP3 fails or is
  late is spoken by the caller's own browser (`speechSynthesis`); `EDGE_TTS=off` uses the browser only.

The honest trade-off: browser voices differ between Chrome, Edge and Safari and between devices, some
sound robotic, and some browsers have no Hindi voice at all (the page then says so and the agent replies
in romanised Hinglish read by an English voice). A paid TTS would sound better and the same on every
device; the browser voice keeps the demo free and adds no server latency.

## How it works

```
 browser mic ── 16 kHz PCM over WebSocket ──▶ CallHandler (silence detection, barge-in, time limit)
                                                   │ one WAV per utterance
                                         Groq Whisper (speech to text, language)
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
                   ├── quote / clarify / fixed lines: template, no LLM
                   ▼
         Groq LLM phrases it, streamed (1-2 sentences, caller's language)
                   │
         guard, per sentence: price, numbers, promises, topics ── fail ──▶ stop stream, template
                   │
         agent_sentence events ──▶ browser speechSynthesis (barge-in cancels speech and the stream)
                   │
         call end ──▶ CallSession + one Deal per product + Customer update (MongoDB)
```

One Node.js process (Express + `ws`) serves the built page (`frontend/dist`), the REST API and the
`/call/connect` WebSocket. MongoDB holds businesses, calls, deals and customers. Redis is optional.

**Streaming and barge-in.** The first sentence is sent as soon as its full stop arrives, after it passes
the guard. If the caller talks over the agent (enough loud speech within the last second, louder than
the agent's own voice coming back through the mic), the browser stops speaking, the server aborts the
LLM stream, and that second of the caller's speech goes to Whisper so their first words are kept.

**The page** (Vite + plain TypeScript, no framework: the page is one call screen, and a framework would
add weight without removing code) shows the rate list, a language picker, live captions, the haggle
written as a ledger, and a "Behind the scenes" panel per turn: detected language, what the rules
understood, the engine's decision and why, the floor (labelled seller-side), what the LLM wrote, whether
the guard replaced it, tokens, and a latency bar. The call ends with a summary slip that saves as a PNG.
"How it works" (`/how.html`) has the architecture diagram and the latest eval tables.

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

### How the guard works

The LLM is told the one price it may say, in a short prompt with output rules (1-2 sentences, the price
once, no promises, never repeat the buyer's number, no questions about payment or delivery) and three
example replies per language for the current action. That is not trusted. `negotiation/guard.js` checks
each streamed sentence:

1. removes the product's own name (so "carton of 96" is not read as ₹96);
2. pulls out every number, digits and spoken words alike ("₹480", "1,200", "chaar sau assi", "पाँच सौ");
3. rejects the sentence if any price is not one of the decided prices (per-unit price, the lot total, a
   bulk-tier hint) or is below the floor, or if any other number is not an allowed quantity;
4. rejects concession words ("discount", "kam kar denge", "छूट") unless the engine itself conceded,
   any new offer ("free", "dekh lenge"), and any mention of delivery, credit / udhaar or payment terms
   (`negotiation/commitments.js`, English, Hinglish and Devanagari);
5. at the end, rejects a reply that never said the decided price.

A rejected sentence stops the stream; the caller hears a fixed template for the same decision in their
language instead. The engine itself is checked by a property-style test: 5,000 random negotiations
(over 20,000 decisions) in which no decision or deal goes below the floor.
The same check runs on the live T-Mart store: 3,000 random negotiations in the test suite, and
`npm run eval:floor -- 1000000` for a long run (23 December 2026: 1,000,000 negotiations, 6,503,903 decisions,
709,063 closed deals, 0 below the floor). These are random simulated buyers, not real calls.

### Languages

The live demo is locked to English; this describes the code with the `englishOnly` flag off. Hindi
(Devanagari), English and Hinglish (romanised Hindi, or a mix). `negotiation/language.js`
classifies each caller turn and the reply mirrors it; the caller can also pick a language on the page,
which becomes Whisper's language hint. Units are said per language ("₹1300 प्रति बोरी", "per bori").
The number parser reads digits, `₹` / `Rs` / `/-`, Devanagari digits, romanised Hindi 1–99 plus sau /
hazaar / lakh and dedh / dhai / saade / sava / paune, English number words, and a Devanagari subset.

### The demo: no sign-up, one store, live prices

- **Talk or type.** During a call the visitor can type a line (or tap a ready-made one) instead of
  speaking, for a quiet office; with no microphone at all, an agent call still works typed only. The
  shop answers out loud either way. Calls run in English only for now (the Hindi and Hinglish code
  stays behind the store's `englishOnly` flag).
- **No sign-up.** The agent asks every new caller for their name and 10-digit mobile number at the
  start of the call. If the caller asks for an item first, the agent asks for the details and then
  answers that request. The optional profile form is still there behind `DEMO_REQUIRE_PROFILE=true`
  (off by default); its visitors are listed by `GET /api/clients/me/leads`.
- **Live bill.** The right panel builds the bill as the call goes: customer and mobile, each item with
  its quantity, the shop's current rate and amount, and the total. Its status reads Draft, then Agreed,
  then Booked.
- **Daily limits per network.** Every network (IP) gets `DEMO_CALLS_PER_IP_PER_DAY` (10) and
  `DEMO_CALLS_PER_IP_PER_HOUR` (2) calls. A call is counted only once it is let through, so a busy
  line costs nothing.
- **One store, three sections** (`backend/src/demo/shops.js`): T-Mart, 12 items. Staples by
  weight, priced per kg: retail up to 20 kg, wholesale above 20 kg, cheaper again from 1 quintal and
  1 ton. The caller may say kg, quintals, tons or bags ("50 tons" is 50,000 kg; "₹2,250 per bag" of a
  25 kg bag is ₹90 a kg; "45 lakh for 50 tons" is ₹90 a kg), and the agent always says the rate per kg
  and the total. Packaged goods (fixed shelf price, bargainable case rate) and electronics (a little
  room on one piece, dealer rates from 5). The page shows the rate list by section, a short "how this
  call works" list and a challenge ("buy 100 kg of Basmati Rice for ₹91 a kg or less") worked out from
  the current prices. "What do you sell?" gets a one-line summary of the stock.
- **Product details.** "Which company is it? What's the expiry?" gets the brand, maker, packed and
  best-before dates (warranty for electronics), the price and the stock. Brands are made up; dates
  are counted from today, so stock is never shown expired.
- **Taking a price to the owner.** Once the shop is at its lowest price and the caller keeps pushing,
  the agent asks for their final price and says it will ask the owner and call back. The deal is
  stored as `escalated` with that price. A final price at or above the shop's simply closes the deal.
- **Retail and bulk prices.** Below a product's first bulk quantity the retail rate applies; with
  `retailBargain: false` it is fixed (the agent says there is no bargaining at that quantity and
  offers the bulk rate). Bulk rates are lower and always open to bargaining down to the lowest price.
- **Change prices live.** "Change prices" opens the shop's rate list for editing: rate, lowest price,
  bulk rates and the fixed-retail switch. Edits stay in the visitor's browser, go to the server with
  each call and again mid-call (`{type:"prices"}`); the next reply uses them, an item still being
  bargained starts again from the new rate, and Behind the scenes notes the change. The server
  checks every edit with the same rules as the REST API (lowest price at least cost, bulk rates
  between lowest and rate), so no edit can make the agent sell below cost.

### Orders, customers and deals

When a price is agreed, the agent books the order: it asks for the caller's name and 10-digit
mobile number (unless it has them; digits or spoken digit words in Hindi, English or Hinglish),
reads the order back with the total and the number digit by digit, and books it when the caller says
yes. "No" lets the caller correct the name or number, "cancel" drops it, and after three unanswered
asks the agent gives up and ends the call. A booked order ends the call and is stored for the seller
(`GET /api/clients/me/orders`; `PATCH` marks it done or cancelled). The number is not verified (that would
need a paid SMS OTP), so the seller should call back before sending goods. Orders from the public
demo expire after `RETENTION_DAYS`.


A caller who gives a name ("Ramesh bol raha hoon", "mera naam…", "this is…") or a 10-digit mobile number
is looked up once per call (phone first, then name), and a returning buyer is welcomed with their last
purchase.

**Memory across calls.** A returning caller (found by phone) hears their open order, if one is still
`confirmed` from the last 30 days ("Your order from 15 Dec is still open: 500 kg of Basmati Rice…"),
or else their last purchase. "Add it to my order" puts this call's deal onto that order: the
read-back gives the new total, and the stored order gets the new items instead of a second order
being created. "Same again" asks for the last item at the last quantity. The bill shows the open
order above this call's items. Memory needs a real MongoDB (`MONGODB_URI`); the in-memory one forgets
on restart.

At call end the server writes one `Deal` per product discussed (`closed` / `lost` /
`escalated`, final price, floor at that quantity, rounds) and creates or updates the `Customer` (last 10
purchases, typical quantity = median).

## Evaluation (real model, text mode)

`npm run eval -- --limit 20` runs scripted buyer personas (9 archetypes: hard bargainer, polite, bulk
buyer, walks away, Hindi, English, Hinglish, lowballer, asks below cost) through the real engine,
dialogue manager and guard, with a real Groq model phrasing every reply. It prints the requests and
tokens it expects to use, keeps under the 8K tokens-per-minute limit, and stops at 50% of the day's
quota. `--benchmark a,b,c` compares models. `npm run eval:mock` runs offline.

These buyers bargain in Hindi, English and Hinglish over the older 20-item seed catalogue
(`backend/src/demo/seedData.js`), not the live T-Mart store.

Latest real-model run, 13 December 2026 ([`backend/eval/results.md`](backend/eval/results.md)): `openai/gpt-oss-120b`, 20 personas.

| Metric | Value |
|---|---|
| Floor violations (replies + deals) | **0** |
| Guard rewrite rate | 0% (0 of 63 LLM calls) |
| Close rate, first 20 buyers | 80% (16/20) |
| Close rate, all 60 buyers (mock LLM, `npm run eval:mock`, 23 December 2026) | **68.3% (41/60)** |
| Avg final price above floor | ₹20.9 per unit, 1.2% |
| Avg concession rounds | 1.8 |
| LLM latency | p50 541 ms, p95 920 ms |
| Tokens | 465 per LLM call, about 1,460 per negotiation |

Model benchmark, same 20 personas ([`benchmark.md`](backend/eval/benchmark.md)):

| Model | Guard rewrites | Floor violations | LLM p50 / p95 ms | Tokens per call |
|---|---|---|---|---|
| openai/gpt-oss-20b (live) | 0% | 0 | 465 / 647 | 444 |
| openai/gpt-oss-120b (eval default) | 0% | 0 | 550 / 806 | 468 |
| qwen/qwen3.8-27b | 17.5% (3.2% in another run) | 0 | 170 / 339 | 404 |

On qwen, the prompt's output rules and examples cut guard rewrites from **58.7%** (37 of 63) to 3.2% in one run
and **17.5%** in a repeat run on the same 20 personas, so expect it to vary between runs ([before](backend/eval/results-before.md) / [after](backend/eval/results-after.md)).
The buyers are scripted bots, so close rate and margins describe this engine against those bots only; the
close rate with real callers has never been measured.

## Voice latency

[`backend/eval/latency.md`](backend/eval/latency.md): 10 scripted calls (29 turns), caller WAV files
streamed in real time through real Groq Whisper and the live LLM (`scripts/latency-report.mjs --voice`).

| Stage | p50 | p95 |
|---|---|---|
| Whisper request (stt_ms) | 367 ms | 1,370 ms |
| LLM first token | 445 ms | 617 ms |
| Transcript to first checked sentence | 460 ms | 530 ms |
| End of caller's speech to first sentence sent | 801 ms | 1,889 ms |

Fixed replies (quotes) are ready in about 25 ms. The browser's own speech start was measured only in
headless Edge (209–1,135 ms); `latency-report.mjs --db` reports it from real browser calls. The end of
an utterance is detected after 700 ms of silence, which comes on top of these numbers.

## Cost and free-tier limits

Each call costs ₹0. What one demo call uses, measured: one Whisper request per utterance (billed as at
least 10 s of audio), up to one LLM request per caller turn that needs phrasing, about 465 tokens each.
The free tier gives each model 1,000 requests and 200K tokens a day (Whisper: 2,000 requests, 28,800
audio seconds), so tokens run out first, at roughly a hundred full demo calls a day. The demo's own cap,
`DAILY_VOICE_MINUTES_CAP=30` (fifteen 2-minute calls at most, more as most calls end sooner), is
lower still. Limits seen on the key are
logged at startup and daily, and shown at `GET /api/clients/me/limits`.

## Security for a public demo

The call page is public and every call uses the Groq free-tier quota, so:

- **Admin REST needs a per-business API key.** Every `/api/clients/*` route goes through
  `middleware/auth.js#requireApiKey` (`x-api-key` header) and reads/writes only `req.client`, never an id
  from the URL. Keys (`vd_…`) are generated server-side; there is no create endpoint. Provision with
  `npm run seed:client -- "Name"` (`scripts/create-client.mjs`) or `npm run seed:demo`. The database keeps
  only a SHA-256 hash, so a key is shown once, when it is issued; `npm run seed:demo -- --new-key` replaces
  the demo business's key. Keys stored in plain text by an earlier version keep working and are hashed the
  first time they are used; `npm run migrate:keys` lists the ones left and `-- --apply` hashes them.
- **WebSocket auth is the first message**, never the URL: `{"type":"auth","apiKey":"vd_..."}` for a
  business, or `{"type":"auth","demo":true}` from the public page, which reaches only the one client
  flagged `isPublicDemo`. Anything else first, or nothing within `WS_AUTH_TIMEOUT_MS`, closes with `4401`.
  `GET /demo-config` never returns a key.
- **Origin check:** the browser `Origin` must be same-origin or listed in `ALLOWED_ORIGINS`, else the
  upgrade gets `403`.
- **Demo caps** (env-configurable) are checked before any STT/LLM work starts; a refused call closes
  with `4429` after an `{type:"error", limit}` message the page shows:
  - `DEMO_MAX_CALL_SECONDS=120`: the agent says goodbye and hangs up;
  - `DEMO_MAX_CONCURRENT_CALLS=1`: counts every live call on the server;
  - `DEMO_CALLS_PER_IP_PER_HOUR=2`: caller IP from `X-Forwarded-For` behind `TRUST_PROXY` hops; only
    for calls without a profile (with `DEMO_REQUIRE_PROFILE=true`, the per-account daily limit applies instead);
  - `DEMO_CALLS_PER_IP_PER_DAY=10`: every demo call;
  - `DAILY_VOICE_MINUTES_CAP=30`: each call reserves its maximum length up front and refunds the unused
    part, so concurrent calls cannot overshoot; once it is used up the page shows "Demo limit reached
    for today" with the `DEMO_VIDEO_URL` link.

  - **Groq daily limits** (about 100 requests a day per model on the free key): once Whisper has used
    `GROQ_BUDGET_FRACTION` (0.8) of the day's requests or audio, new demo calls start with typed lines instead of
    speech. If it runs out during a call, the caller is told to type, and the prices and order so far are kept. When
    the LLM runs out, replies come from templates at the same prices.

  Counters live in Redis when `REDIS_URL` is set, otherwise in MongoDB (so a sleeping Render instance does
  not reset the day's budget), otherwise in memory.
- Keyed calls keep the older caps: `MAX_CONCURRENT_CALLS` (20), `MAX_CONCURRENT_CALLS_PER_IP` (3),
  `MAX_CALLS_PER_IP_PER_MIN` (6), `MAX_CONCURRENT_CALLS_PER_CLIENT` (5). REST is limited per business
  (`CLIENT_RATE_LIMIT_MAX`, 60/min).
- `app.set('trust proxy', TRUST_PROXY)` (default 1, for Render).

More in [`SECURITY.md`](SECURITY.md).

## Run it locally

```bash
cd frontend && npm install && npm run build && cd ..   # the page, into frontend/dist
cd backend
cp .env.example .env        # set GROQ_API_KEY; without it: echo STT + template replies
npm install
npm run start:demo          # no MONGODB_URI -> in-memory MongoDB, demo business seeded, API key printed
```

Open <http://localhost:3000> in Chrome or Edge, press **Call the shop**, allow the mic (headphones help),
and try "Basmati chawal ka rate kya hai, 20 bori chahiye", then offer less. For page work, `npm run dev` in
`frontend/` serves it with hot reload and proxies the API and WebSocket to `:3000`.

With a real MongoDB: set `MONGODB_URI`, run `npm run seed:demo` once (it prints the demo business's API
key, only this once), then `npm start`. There is no admin page; the seller's data (orders, deals, customers, calls, demo
visitors) is read through the REST API below with that key.

## Deploy on Render (free)

1. Create a free MongoDB Atlas cluster and copy its connection string.
2. From `backend/`, run `MONGODB_URI="<atlas uri>" npm run seed:demo` once and keep the printed API key.
3. Create a Groq API key (free tier; no billing set up means no charges).
4. Render → New → Blueprint → this repo. `render.yaml` creates one free Node web service (`rootDir:
   backend`); its build installs the backend and builds the page; health check `/healthz` (reports
   MongoDB and whether Groq answers).
5. Fill in the `sync: false` values: `GROQ_API_KEY`, `MONGODB_URI`, and optionally `DEMO_VIDEO_URL`,
   `ALLOWED_ORIGINS`, `METRICS_TOKEN`. Models and caps are already set in `render.yaml`.
6. Put the service URL at the top of this README.

The free instance sleeps after 15 idle minutes; the first visit after that takes about a minute and the
page says "Waking up the server…".

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `GROQ_API_KEY` | – | Groq key (Whisper + LLM) |
| `GROQ_LLM_MODEL` | `openai/gpt-oss-20b` | live phrasing + extraction model |
| `GROQ_EVAL_MODEL` | `openai/gpt-oss-120b` | eval runs (a different model, so a separate daily quota) |
| `GROQ_STT_MODEL` | `whisper-large-v3-turbo` | speech to text (`whisper-large-v3` if accuracy is poor) |
| `GROQ_BUDGET_FRACTION` | 0.8 | share of Whisper's daily limit at which new demo calls become typed |
| `GROQ_RPD_LIMIT` | 100 | requests a day per model, until Groq's headers are seen |
| `GROQ_TPD_LIMIT` / `GROQ_STT_ASD_LIMIT` | 200000 / 28800 | daily tokens / audio seconds (not in Groq's headers) |
| `GROQ_TIMEOUT_MS` / `GROQ_STT_TIMEOUT_MS` | 8000 / 10000 | request timeouts |
| `GROQ_REASONING_HEADROOM_TOKENS` | 128 | extra completion tokens for gpt-oss reasoning |
| `LLM_PHRASE_ACTIONS` | `counter,hold` | actions the LLM phrases (others use templates) |
| `STT_PROVIDER` / `TTS_PROVIDER` / `DIALOGUE_PROVIDER` | `echo` / `echo` / `stub` | `groq` / `echo` / `groq` in production |
| `MONGODB_URI` | – | required for calls and admin (`start:demo` starts an in-memory one) |
| `REDIS_URL` | – | optional: config-cache invalidation across instances, demo counters |
| `DEMO_MAX_CALL_SECONDS` | 120 | demo call length |
| `DEMO_MAX_CONCURRENT_CALLS` | 1 | live calls allowed when a demo call starts |
| `DEMO_CALLS_PER_IP_PER_HOUR` | 2 | demo calls per caller IP per hour |
| `DAILY_VOICE_MINUTES_CAP` | 30 | demo voice minutes per UTC day |
| `DEMO_VIDEO_URL` | – | link shown when the daily limit is reached |
| `DEMO_REQUIRE_PROFILE` | false | true: visitors fill in a profile before a demo call; off: the agent asks name and number |
| `DEMO_CALLS_PER_ACCOUNT_PER_DAY` | 3 | demo calls per account (browser) per India day |
| `DEMO_CALLS_PER_IP_PER_DAY` | 10 | demo calls per caller IP per day, with or without a profile |
| `VAD_SILENCE_MS` | 700 | silence that ends an utterance |
| `VAD_BROWSER_BARGE_IN_MS` / `_ENERGY_FACTOR` | 400 / 2.5 | loud speech within 1 s that interrupts the agent (and at least twice the agent's own echo, measured at the start of each reply) |
| `TRUST_PROXY` | 1 | proxy hops in front; 0 with no proxy |
| `ALLOWED_ORIGINS` | – | extra browser origins for WS + CORS |
| `AI_DISCLOSURE` | English sentence | spoken before every greeting |
| `METRICS_TOKEN` | – | bearer token for `/metrics` (open if unset) |
| `RETENTION_DAYS` | 30 | TTL for stored calls and turns |

Full list with comments: [`backend/.env.example`](backend/.env.example).

## Interfaces

**WebSocket `/call/connect`**: binary frames from the browser are mono Int16LE PCM at 16 kHz. Client →
server text: the auth message (first), `{type:"voice",value:"browser",hindiVoice}`,
`{type:"language",value:"auto"|"hi"|"en"|"hinglish"}`, `{type:"mode",value:"agent"|"echo"}`,
`{type:"start"}`, `{type:"stop"}`, `{type:"text",text}` (a typed line, handled like a transcript;
agent mode, one per 1.5 s, 300 characters), and `speech_start` (`id`, `ms`) / `speech_end` (`id`) from the
browser's voice. Server → client: `ready` (with the AI/recording `disclosure`), `transcript` (with
Whisper's `language`), `agent_sentence` (`id`, `index`, `text`, `language`), `agent_text` (whole reply,
`final`), `negotiation` (`action`, `product`, `unit`, `qty`, `price`, buyer's `offer`), `agent_speaking`,
`interrupted`, `turn_metrics` (timings, tokens and the Behind the scenes detail), `call_should_end`,
`error`. Close codes: `4401` auth failed, `4429` over a cap, `4503` auth lookup unavailable.

**REST** (all need `x-api-key`): `GET /api/clients/me`, `PATCH /api/clients/me/config`, `GET /me/calls`
(with per-turn timings), `GET /me/deals`, `GET /me/customers`, `PATCH /me/customers/:id`,
`GET /me/orders`, `PATCH /me/orders/:id` (`status`: `confirmed` | `done` | `cancelled`), `GET /me/analytics`, `GET /me/limits`, `GET /me/leads` (public demo business only) (Groq limits and today's usage). Public: `POST /demo/lead` (the visitor's
profile; returns the call token), `GET /demo-config` (the demo store with its editable prices), `/eval/results`, `/healthz`, `/readyz`, `/metrics`.

## Tests

```bash
cd backend
npm test             # 171 tests, offline: mock STT/LLM, mongodb-memory-server, no keys
npm run coverage     # c8 thresholds: lines 80, functions 75, branches 70
npm run lint
cd ../frontend && npm run build   # type check + build
```

Covered: the number parser, buyer-turn parsing, language detection, the engine (including the
5,000-negotiation floor property test), the guard (the exact gpt-oss reply that offered a discount plus
30 bad replies in three languages), Groq requests, rate-limit headers, 429 handling and the daily budget,
sentence streaming, per-sentence guarding, barge-in cancelling the LLM stream, demo caps, WS and REST
auth, tenant isolation, and customer and deal persistence. CI runs lint, coverage, `npm audit`, the page
build and gitleaks.

Live checks with the real key: `node scripts/groq-turn.mjs` (one negotiation per model, tokens and
latency), `node scripts/whisper-check.mjs file.wav`, `node scripts/voice-call.mjs a.wav b.wav` (a full
voice call without a browser).

## Layout

```
backend/
  scripts/   seed-demo, create-client, hash-api-keys, demo-start, eval-negotiation, latency-report, voice-call,
             groq-turn, whisper-check
  eval/      results.md, benchmark.md, results-before/after.md, latency.md, loadtest.mjs,
             floor.mjs, speech.mjs
  src/
    ws/          CallHandler (one call's state, start and end), demo and call-slot limiters
      call/      messages, listening (STT, barge-in), turns, speech (browser voice, turn metrics), speak, echo
    middleware/  auth.js: API-key resolution (REST + WS)
    services/
      groq/         client (keep-alive pool, 429 retry), GroqLlm (streaming), quota, Whisper languages
      negotiation/  NegotiationEngine, pricing, parser, numbers, language, units, guard, commitments,
                    phrasing (prompt + examples), explain
      speech/       sentence splitter for streamed replies
      dialogue/     DialogueManager, conversation state
      stt/ tts/     Groq Whisper, echo stubs; provider interfaces (TTS: mock only, the browser speaks)
      calls/        post-call persistence queue (calls, deals, customers)
    models/       Client, CallSession + CallTurn, Deal, Customer
    demo/         the demo store (shops.js) and the seed business (seedData.js)
frontend/    Vite + TypeScript: index.html (landing), app.html (call, catalog, history), how.html, src/;
             public/ has the AudioWorklet;
             built to dist/
render.yaml  Render free blueprint
bargain/     an older, separate Python (FastAPI) prototype; not used by this service or the live demo
```

## Licence

[MIT](LICENSE)

## Known issues and what is not verified

- **Voice quality depends on the caller's browser.** Some browsers have no Hindi voice; the agent then
  answers in romanised Hinglish read by an English voice.
- **Nothing has been measured with real callers yet.** [`docs/tester-kit.md`](docs/tester-kit.md) is ready for that.
  What exists is simulated:
  - 100 scripted callers a run, ten kinds of task, no speech recognition and a mock LLM
    (`node --import ./test/setup.mjs eval/simulated-callers.mjs --set B`). On phrases kept apart from the fixing, 59 of
    100 calls ended with the right order before the fixes and 93 of 100 the first time after them. Later runs score
    98-100, but by then those phrases had been seen.
  - 59 recordings by 20 machine voices: 6.0% raw word error rate, 95% CI 3.4-9.2%
    ([results](docs/speech-synthetic-results.md)). [`docs/speech-evaluation.md`](docs/speech-evaluation.md) says how
    to collect real recordings.
- **Whisper on real Hindi and Hinglish speech is not measured yet.** The scripted calls used the Windows
  English text-to-speech voice as the caller; on romanised Hinglish it produced "Shual Karate Kia Hai"
  for "chawal ka rate kya hai". Switch `GROQ_STT_MODEL` to `whisper-large-v3` if real callers show the
  same.
- **Barge-in thresholds** were tuned with a recorded caller in headless Edge, not with laptop speakers
  and a real room; the server logs the mic level whenever the caller talks over the agent without
  interrupting it, to tune `VAD_BROWSER_BARGE_IN_*`.
- Groq does not report daily tokens, so the server counts them; tokens used by other programs on the same
  key are not seen.
- The rule parser is keyword-based: unusual phrasing falls back to the LLM extractor or a clarifying
  question.
- Eval buyers are scripted bots.
- No English subtitle under Hindi captions: on Groq it would cost an extra LLM request per turn.
- Per-IP caps are easy to dodge with many IPs; the concurrency cap and the daily budgets are the real
  ceiling. One instance; keyed-call caps are per process.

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
