# ADR 0006: Authenticate WebSockets with the first message

Status: accepted (2026-10). Changes the public WS protocol: the `?apiKey=` URL parameter is no longer read.

## Context
Browsers cannot set an `Authorization` header on a WebSocket. The original design put the API key in the
URL, where it lands in proxy and ALB access logs and browser history.

## Options
1. Key in the query string. Simple; leaks into logs.
2. Key in `Sec-WebSocket-Protocol` (subprotocol). No extra round trip, but the value is a header that
   proxies may log, and the server must echo a protocol back.
3. Key in the first message `{"type":"auth","apiKey":"..."}`, with a 5 s deadline, a cap on sockets
   waiting for auth, and Origin checked at the upgrade.
4. Short-lived signed ticket from a REST call, then connect. Best for third-party embeds; needs a ticket
   store or signing key and one more request.

## Decision
Option 3 (`backend/src/app.js`). Anything other than an auth message first, a wrong key, or silence for
`WS_AUTH_TIMEOUT_MS` closes the socket with 4401. Over capacity closes with 4429. Frames sent right after
auth are buffered (max 50) and replayed so the greeting is not lost.

## Trade-offs
- The upgrade itself is accepted before auth, so unauthenticated sockets exist briefly; bounded by
  `WS_MAX_PENDING_AUTH` (100) and the 5 s timeout.
- Option 4 is the better fit if the widget is ever embedded on customers' sites.
