# VoiceDesk WebSocket concurrency load test

In-process server, real WebSocket clients on loopback, mock STT/TTS/LLM (no network providers),
cap maxConcurrentCalls=20, 5 turns per accepted call. Turn RTT = client 'stop' -> agent_text.
CIs: cluster bootstrap by call, 10,000 resamples, seed 20261026.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
| 10 | 10 | 0 | 0 | 50 | 40.3 [33.0, 45.9] | 66.7 [52.3, 67.2] | 0.7 |
| 20 | 20 | 0 | 0 | 100 | 51.3 [51.2, 57.2] | 82.5 [77.4, 82.8] | 0.5 |
| 25 | 20 | 5 | 0 | 100 | 48.4 [48.4, 48.4] | 126.0 [125.7, 126.3] | 0.7 |
| 30 | 20 | 10 | 0 | 100 | 112.4 [107.3, 113.1] | 118.8 [118.4, 119.6] | 0.9 |

## Limitations
- Measures server-side WS/session overhead and the admission limit only; real STT/LLM/TTS latency and
  provider rate limits dominate real calls and are not exercised. Single process, loopback, one machine.
