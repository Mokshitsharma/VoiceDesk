# ADR 0001: Scale WebSocket calls with a sticky ALB and Redis pub/sub

Status: accepted (2026-10)

## Context
Each call is a long-lived WebSocket carrying 16 kHz PCM both ways, plus a Deepgram socket opened by the
server. A call's state (VAD counters, conversation, booking slots, provider sockets) lives in the process
that accepted it. More than one instance is needed for availability and for more than 20 concurrent calls.
Admin edits to a business's config must reach every instance.

## Options
1. One big instance, scale vertically. Simple, but one task failure drops every call and there is no
   rolling deploy.
2. Several instances behind an ALB; each WebSocket stays on its instance; share only tenant-config changes
   through Redis pub/sub. Cookie stickiness keeps one browser's page and API calls on one task.
3. Externalise all call state to Redis so any instance can resume any call. Every audio frame and turn
   would touch Redis, adding latency to the hottest path, and a reconnect would still need a new provider
   socket, so a dropped call cannot really be resumed.
4. A dedicated media server / SFU (e.g. LiveKit). Strong for WebRTC at scale, but a new component to run
   and pay for, which nothing measured here justifies.

## Decision
Option 2. The ALB forwards the upgrade; the TCP connection pins the call to one task. Redis carries only
cache invalidation (`voicedesk:client-invalidate`). Redis is optional: without it the 60 s cache TTL bounds
staleness.

## Trade-offs
- A task crash drops its calls; callers must redial. Accepted for an MVP receptionist.
- The call limiter is per instance, so per-tenant caps are per task until it moves to Redis.
- ALB idle timeout is raised to 300 s so silent holds do not cut calls.
