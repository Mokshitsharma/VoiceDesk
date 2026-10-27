# VoiceDesk WebSocket concurrency load test

In-process server, real WebSocket clients on loopback, mock STT/TTS/LLM (no network providers),
cap maxConcurrentCalls=20, 5 turns per accepted call. Turn RTT = client 'stop' -> agent_text.
CIs: cluster bootstrap by call, 10,000 resamples, seed 20261026.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
| 10 | 10 | 0 | 0 | 50 | 90.6 [89.6, 91.6] | 153.4 [153.2, 153.4] | 1.1 |
| 20 | 20 | 0 | 0 | 100 | 88.4 [88.0, 88.4] | 107.0 [106.5, 107.2] | 0.5 |
| 25 | 20 | 5 | 0 | 100 | 60.8 [60.4, 60.9] | 134.3 [134.3, 136.1] | 0.5 |
| 30 | 20 | 10 | 0 | 100 | 77.4 [77.3, 77.4] | 142.3 [142.2, 142.3] | 0.6 |

## Limitations
- Measures server-side WS/session overhead and the admission limit only; real STT/LLM/TTS latency and
  provider rate limits dominate real calls and are not exercised. Single process, loopback, one machine.
