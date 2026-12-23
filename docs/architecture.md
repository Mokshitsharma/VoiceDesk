# VoiceDesk architecture

> **Note (Dec 2026):** written for the earlier appointment-receptionist version. The audio pipeline, auth,
> caching, post-call queue, failure-mode and load sections still describe the code. Booking, Deepgram/Groq as
> primary providers and the cost table do not: the agent now negotiates prices with Sarvam providers. See the
> README for the current design.

VoiceDesk is a browser-to-server voice receptionist. One Node.js process serves the static pages and the
`/call/connect` WebSocket; each call runs STT -> dialogue -> TTS inside that process. MongoDB holds tenant
config, calls, turns and bookings; Redis (optional) carries cross-instance cache invalidation.

Everything below describes code on branch `hardening/2026-10` unless marked **planned**.

## Diagram

```mermaid
flowchart LR
    B["Browser (AudioWorklet, PCM16 16 kHz)"] -- "WSS /call/connect" --> LB["ALB (sticky cookie, idle 300 s)"]
    LB --> N1["backend task 1"]
    LB --> N2["backend task N"]
    subgraph task["backend task (Node 20, src/app.js)"]
      UP["upgrade: Origin check, pending-auth cap"] --> AUTH["first message = auth (API key)"]
      AUTH --> LIM["call limiter: global 20 / per-IP / per-tenant"]
      LIM --> CH["CallHandler: VAD, barge-in, frame limits, backpressure"]
      CH --> STT["STT: Deepgram stream (breaker) / echo stub"]
      STT --> DM["DialogueManager: sanitize, escalate, injection guard, FAQ, booking, LLM"]
      DM --> BF["BookingFlow + bookingService (server-side validation, IST)"]
      DM --> LLM["Groq (breaker, 8 s timeout), else static fallback"]
      DM --> TTS["TTS: Deepgram Aura (breaker), else tone fallback"]
      CH --> Q["post-call queue (bounded, retry, dead-letter)"]
      CACHE["client config + FAQ cache (TTL 60 s, single-flight)"]
    end
    N1 & N2 --> M[("MongoDB: clients, callsessions, callturns, bookings")]
    N1 & N2 <--> R[("Redis pub/sub: voicedesk:client-invalidate")]
    Q --> M
    AUTH --> CACHE
```

## Components

| Component | File | Role |
|---|---|---|
| HTTP + WS server | `backend/src/app.js` | helmet CSP, CORS allowlist, `/healthz`, `/readyz`, `/metrics`, REST rate limit, WS upgrade with Origin check, first-message auth (close 4401), graceful shutdown |
| Call limiter | `backend/src/ws/callLimiter.js` | global (20), per-IP, per-IP-per-minute and per-tenant caps; over the limit -> close 4429 before any paid provider is touched |
| CallHandler | `backend/src/ws/callHandler.js`, `backend/src/ws/call/` | one per call: frame size/rate limits, VAD end of utterance, barge-in (200 ms sustained speech), turn cap, max duration, outbound backpressure, per-turn timings, AI/recording disclosure |
| DialogueManager | `backend/src/services/dialogue/DialogueManager.js` | ordered fast paths; only the last step calls the LLM |
| BookingFlow / bookingService | `backend/src/services/booking/` | slot filling; chrono-node in the business time zone (default Asia/Kolkata); every field validated server-side and re-checked at write time; unique index prevents double booking |
| Providers | `backend/src/services/{stt,tts,dialogue}/` | Deepgram STT/TTS, Groq LLM; offline echo/stub providers; circuit breakers in `util/circuitBreaker.js` |
| Client cache | `backend/src/middleware/auth.js` | tenant config + FAQ, keyed by SHA-256 of the API key |
| Post-call queue | `backend/src/services/calls/postCall.js`, `util/jobQueue.js` | idempotent upsert of call + turn records, redacted transcripts |
| Analytics | `GET /api/clients/me/analytics` | per-business outcome counts, turns by intent, latency avg/max; tenant taken from the key only |

## Data and retention

| Data | Where | Retention |
|---|---|---|
| Tenant config, FAQ, API key (SHA-256 hash only) | `clients` (Mongo) | until deleted by an operator |
| Call record (outcome, redacted transcript, turn count) | `callsessions` | TTL index, `RETENTION_DAYS` (default 30) |
| Turn record (intent, stt/llm/tts/total ms; no text) | `callturns` | TTL index, same |
| Bookings | `bookings` | business record, not auto-deleted |
| Audio | never stored | streamed only |
| Logs | stdout JSON (pino) -> CloudWatch | 14 days; phones, cards, emails and keys redacted in-process |
| Eval / load-test results | `results/` in git | permanent |

Backup/restore (**planned**, not tested): daily `mongodump --gzip` to the encrypted S3 bucket in `infra/`;
restore with `mongorestore --gzip --drop`. Target RPO 24 h, RTO 1 h. No restore script exists yet.

## Per-stage latency budget (1.5 s from end of caller speech to first agent audio)

The split is a design target, not a measurement. The only measured latencies come from mock providers (see
`results/`): they show the in-process pipeline overhead is a few milliseconds. Real provider latency has
**not** been measured.

| Stage | Budget | Enforced today by |
|---|---|---|
| End-of-utterance detection | 700 ms (`VAD_SILENCE_MS`) | fixed config; this is part of what the caller waits |
| STT final after end of speech | 250 ms | Deepgram stream; 5 s connect timeout + breaker |
| Dialogue fast path | < 5 ms | in-process |
| Dialogue LLM (when used) | 400 ms | Groq request timeout is 8 s, far above budget (open item: lower it once real latency is measured) |
| TTS first audio | 130 ms | Deepgram Aura streaming; no explicit timeout (open item) |
| Server overhead (routing, WS) | < 20 ms | measured with mock providers, see `results/` |
| **Total** | **1,500 ms** | `PipelineTimer` logs a warning per turn when `total_ms` > 1500 |

## Scaling

- One task admits at most `MAX_CONCURRENT_CALLS` (20) calls; the next one gets close code 4429. The limiter
  is in-process, so N tasks admit up to 20 x N calls and per-tenant caps are per task. A cluster-wide cap
  would use Redis `INCR` with expiry; the limiter API is already async for that swap (**planned**).
- A call's WebSocket stays on one task for its whole life, so nothing about a live call is shared. ALB
  cookie stickiness keeps one browser's page and API requests on the same task.
- The state that must cross instances is tenant config: an admin `PATCH /api/clients/me/config` drops the
  local cache entry and publishes the client id on Redis channel `voicedesk:client-invalidate`; the other
  instances drop theirs. Without Redis the 60 s TTL bounds staleness. See ADR 0001 and ADR 0004.
- Backpressure and per-call memory: inbound audio frames that are empty, odd-length, over 32 KB, or above
  100 frames/s are dropped; any WS message over 64 KB closes the socket (1009); outbound TTS audio is
  aborted if the socket buffer stays above 1 MB for 2 s; a call ends after 200 turns or 15 minutes; at
  most 50 frames are held while auth is in flight; utterances are cut to 500 characters.
- Post-call work (persisting call and turn rows) goes through a bounded in-process queue (1,000 jobs,
  3 attempts, exponential backoff + jitter, dead-letter list). Summaries and confirmation messages are not
  implemented; they would be further job types on the same queue (**planned**). See ADR 0005.

## Failure modes

| What breaks | What the caller sees | Recovery |
|---|---|---|
| Deepgram STT down / breaker open | agent apologises and ends the call | breaker half-opens after 30 s; the next call retries |
| Groq slow or failing | static fallback reply | breaker opens after 3 failures, half-opens after 30 s; fast paths keep working |
| Deepgram TTS fails before first audio | tone audio instead of speech (text still shown) | breaker + fallback provider |
| MongoDB down | new calls refused (503 at upgrade); `/readyz` 503 so the ALB stops routing | driver reconnect; live calls continue; post-call writes retried, then dead-lettered |
| Redis down | nothing; config edits reach other instances only after the 60 s TTL | ioredis reconnect |
| Task crash / deploy | calls on that task drop and must redial | ALB health check; on SIGTERM live callers get `call_should_end` and the queue drains |
| Client stops reading audio | agent audio aborted for that call only | backpressure guard |
| Abuse: floods, oversized frames, many calls | frames dropped, socket closed, 4429 | limits above |

## Capacity and cost

Load test (`cd backend && npm run loadtest`, saved under `results/runs/*-loadtest`): in-process server, real
WebSocket clients on loopback, mock providers, 10/20/25/30 offered calls. Exactly 20 are admitted at every
level at or above the limit, the rest get 4429, and no admitted call errors. The admission limit, not CPU,
bounds capacity in this test; CPU and memory per call with real Deepgram sockets have not been measured.
See the README "Load test" block for the numbers.

Back of envelope:
- Rate: a call produces a turn every 10-20 s, so 20 calls is about 1-2 turns/s per task.
- Storage: roughly 4 KB per call record plus 0.2 KB per turn; 1,000 calls/day with 30-day retention is about
  150 MB, inside the MongoDB Atlas free tier (512 MB).

Cost per 5-minute call with 15 turns, about half answered by the LLM. Prices are assumed list prices in USD
and must be re-checked before use:

| Item | Assumption | Cost |
|---|---|---|
| Deepgram streaming STT | 5 min x $0.0058/min | $0.029 |
| Deepgram Aura TTS | ~1,200 chars x $0.015 per 1k chars | $0.018 |
| Groq `openai/gpt-oss-20b` | ~8 requests x (~800 in + 60 out tokens) at $0.10 / $0.50 per M tokens | < $0.001 |
| Fargate share | 0.5 vCPU + 1 GB task (~$0.025/h) shared by 20 calls for 5 min | ~$0.0001 at full load |
| **Total** | | **~$0.05 per call (~$50 per 1,000 calls)**, dominated by the speech providers |

Fixed AWS cost of the `infra/` stack with one task running all month (us-east-1 list prices; ap-south-1 is
slightly higher): Fargate 0.5 vCPU / 1 GB ~$18, ALB ~$22 (hours + 1 LCU), CloudWatch logs and alarms ~$3,
Secrets Manager 5 secrets ~$2, ECR and S3 < $1, so **about $46/month**. MongoDB Atlas M0 and a free Redis
tier cost $0. No NAT gateway.

## Observability and SLOs

- JSON logs with call id, tenant id prefix and per-turn timings; `x-request-id` on every HTTP response.
- `/metrics` (Prometheus text, optional bearer token): HTTP status classes, WS rejections by reason, dropped
  frames, active calls, breaker state, cache hit ratio, queue size, dead letters, turn latency histograms.
- SLO targets (not yet measured in production): 95% of turns reach first agent audio within 1.5 s; 99.5% of
  call attempts within capacity are accepted; 99.9% of finished calls are persisted.
- Alarms as code in `infra/storage_monitoring.tf`: ALB 5xx, unhealthy targets, CPU, monthly budget.

## Decision records

- [0001](adr/0001-websocket-sticky-sessions-and-redis-pubsub.md) WebSocket scaling: sticky ALB + Redis pub/sub
- [0002](adr/0002-zero-llm-fast-path-and-server-side-booking-validation.md) Zero-LLM fast paths and server-side booking validation
- [0003](adr/0003-provider-fallback-chains-with-circuit-breakers.md) Provider fallback chains with circuit breakers
- [0004](adr/0004-in-memory-config-cache-with-invalidation.md) In-memory config cache with invalidation
- [0005](adr/0005-in-process-post-call-queue.md) In-process post-call queue
- [0006](adr/0006-first-message-websocket-auth.md) First-message WebSocket auth
