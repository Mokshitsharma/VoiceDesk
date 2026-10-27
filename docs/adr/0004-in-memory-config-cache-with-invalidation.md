# ADR 0004: In-memory business config cache with invalidation

Status: accepted (2026-10)

## Context
Every call and every REST request resolves an API key to a business (config, hours, FAQ). That lookup sits
on the call-setup path. Admins edit config rarely, and an edit must take effect quickly on every instance.

## Options
1. Query MongoDB every time. Always fresh; adds a network round trip to call setup and to every API call.
2. Per-process in-memory map keyed by SHA-256 of the API key, 60 s TTL, single-flight on misses, explicit
   invalidation on admin PATCH, broadcast over Redis pub/sub.
3. Shared Redis cache. Still a network hop per lookup, plus serialisation, and a second source of truth.

## Decision
Option 2 (`backend/src/middleware/auth.js`). Each entry holds exactly one tenant's document, so a key can
only return its own tenant. Hit ratio is exported on `/metrics`.

## Trade-offs
- If a pub/sub message is lost, another instance can serve config up to 60 s old.
- A live call keeps the config it started with; edits apply to the next call.
- Tests cover single-flight, TTL expiry, cross-instance invalidation and tenant isolation
  (`backend/test/db.test.js`).
