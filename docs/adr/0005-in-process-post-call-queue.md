# ADR 0005: In-process bounded queue for post-call work

Status: accepted (2026-10)

## Context
When a call ends, its record and per-turn timings are written to MongoDB. Later work (summaries,
confirmation messages) would also run after the call. None of it may block or crash the call path.

## Options
1. Write inline in the WebSocket close handler. A slow or down database delays shutdown and loses data on
   errors.
2. Bounded in-process queue: 1,000 jobs, concurrency 2, 3 attempts with exponential backoff + jitter,
   dead-letter list, drained on graceful shutdown. Jobs are idempotent upserts keyed by `callId`.
3. External queue (SQS, BullMQ on Redis). Survives a task crash and allows separate workers, but adds a
   service and a worker role that the current volume does not need.

## Decision
Option 2 (`backend/src/util/jobQueue.js`, `backend/src/services/calls/postCall.js`). Because jobs are
idempotent, moving to SQS or BullMQ later only changes where jobs are pushed.

## Trade-offs
- Jobs still in memory are lost if the task is killed without SIGTERM.
- Summaries and confirmations are not implemented; they would be new job types on this queue.
