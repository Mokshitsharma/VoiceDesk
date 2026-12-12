# VoiceDesk WebSocket concurrency load test

In-process server, real WebSocket clients on loopback, mock STT/TTS/LLM (no network providers),
cap maxConcurrentCalls=20, 5 turns per accepted call. Turn RTT = client 'stop' -> agent_text.
CIs: cluster bootstrap by call, 10,000 resamples, seed 20261026.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
| 10 | 10 | 0 | 0 | 50 | 23.6 [23.5, 23.7] | 45.8 [45.5, 46.4] | 0.2 |
| 20 | 20 | 0 | 0 | 100 | 32.2 [31.9, 32.7] | 47.1 [46.9, 47.5] | 0.2 |
| 25 | 20 | 5 | 0 | 100 | 30.7 [30.7, 30.8] | 32.1 [32.1, 32.2] | 0.2 |
| 30 | 20 | 10 | 0 | 100 | 31.3 [31.2, 31.3] | 31.8 [31.8, 31.8] | 0.2 |

## Limitations
- Measures server-side WS/session overhead and the admission limit only; real STT/LLM/TTS latency and
  provider rate limits dominate real calls and are not exercised. Single process, loopback, one machine.
