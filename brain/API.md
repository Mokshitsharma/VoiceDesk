# API

Author: Mokshit Sharma

## HTTP

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/healthz` | None | Liveness |
| GET | `/readyz` | None | Readiness |
| GET | `/metrics` | Bearer token when configured | Metrics |
| GET | `/demo-config` | None | Demo key, or null |
| Various | `/api/clients/*` | `x-api-key` | The authenticated business's config, transcripts and bookings |

Every `/api/clients` handler uses `req.client`, never an id from the URL. There is no list or create route; clients are created with `scripts/create-client.mjs`.

## WebSocket: `/call/connect`

Send `{type:"auth",apiKey:"..."}` first. Binary frames carry audio in both directions.

- Client messages: `mode`, `start`, `stop`.
- Server messages: `ready`, `partial_transcript`, `agent_text`, `agent_speaking`, `interrupted`, `call_should_end`, `booking_confirmed`, `error`.
- Close codes: `4401` auth failed, `4429` over capacity, `4503` auth lookup unavailable, `1009` frame too large.
