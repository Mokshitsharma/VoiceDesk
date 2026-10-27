# ADR 0003: Provider fallback chains with circuit breakers

Status: accepted (2026-10)

## Context
A live call cannot wait on a dead provider. Deepgram (STT, TTS) and Groq (LLM) are paid network services
with free tiers; outages and slowdowns must degrade the call, not hang it or crash the process.

## Options
1. Retry each failing request. Doubles latency on a real-time path and hammers a provider that is down.
2. Per-dependency circuit breakers (3 consecutive failures -> open; half-open after 30 s), each with a
   fallback that works offline.
3. A second paid vendor per stage (e.g. another STT and LLM). More resilience, but more keys, more cost
   and more code paths to test; not justified before real outage data exists.

## Decision
Option 2, with these chains as built:
- STT: Deepgram streaming behind `breakers.stt` (5 s connect timeout). If the breaker is open the agent
  says it is having trouble and ends the call; there is no second STT (an offline Whisper adapter is out
  of scope for this pass).
- LLM: Groq behind `breakers.llm` (8 s request timeout) -> static fallback reply. Fast paths keep working
  because they never touch the LLM.
- TTS: Deepgram Aura behind `breakers.tts` -> offline tone generator, only if the primary fails before its
  first audio chunk (two voices are never spliced mid-sentence).

## Trade-offs
- The STT fallback is "end the call politely", which loses the call but never leaves a caller talking to
  nothing.
- The 8 s LLM timeout is longer than the whole 1.5 s turn budget; it should be lowered once real Groq
  latency is measured.
- Breakers are per process, so each instance learns about an outage separately.
