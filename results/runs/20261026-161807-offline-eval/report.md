# VoiceDesk offline eval

Synthetic, hand-labelled data; mock STT/TTS/LLM (no API keys). Seed 20261026, 10,000 bootstrap resamples
(latency CIs: cluster bootstrap by call, 22 calls x 10 turns).

| Metric | n | Value [95% CI] |
|---|---|---|
| Intent accuracy (4-way) | 160 | 0.594 [0.519, 0.669] |
| faq precision / recall | 50 | 0.717 [0.583, 0.844] / 0.660 [0.525, 0.791] |
| booking precision / recall | 45 | 0.929 [0.818, 1.000] / 0.578 [0.429, 0.723] |
| escalation precision / recall | 35 | 1.000 [1.000, 1.000] / 0.371 [0.212, 0.538] |
| other precision / recall | 30 | 0.315 [0.209, 0.425] / 0.767 [0.606, 0.912] |
| Escalation recall (exact CP) | 35 | 0.371 [0.215, 0.551] |
| Booking success (valid requests) | 40 | 0.750 [0.625, 0.875] |
| Zero-LLM fast-path share (labelled set) | 160 | 0.556 [0.475, 0.631] |
| Pipeline overhead total p50 / p95 / p99 ms (mock providers) | 220 | 0.0 [0.0, 0.0] / 1.0 [0.0, 1.0] / 2.0 [1.0, 4.0] |
| Turns within 1500 ms budget (mock providers) | 220 | 1.000 [1.000, 1.000] |

## Confusion matrix (rows = label)

| label \ predicted | faq | booking | escalation | other |
|---|---|---|---|---|
| faq | 33 | 2 | 0 | 15 |
| booking | 4 | 26 | 0 | 15 |
| escalation | 2 | 0 | 13 | 20 |
| other | 7 | 0 | 0 | 23 |

## Per-stage latency (ms, p50 / p95 / p99)

- stt_ms: 0.0 [0.0, 0.0] / 0.0 [0.0, 0.0] / 0.0 [0.0, 1.8]
- llm_ms: 0.0 [0.0, 0.0] / 0.0 [0.0, 1.0] / 1.0 [0.0, 2.6]
- tts_ms: 0.0 [0.0, 0.0] / 0.0 [0.0, 0.0] / 0.0 [0.0, 2.4]
- total_ms: 0.0 [0.0, 0.0] / 1.0 [0.0, 1.0] / 2.0 [1.0, 4.0]

Booking phrasings that failed: Thursday at 5 in the evening; wednesday at half past ten.

## Limitations

- Latency uses in-process mock providers, so it measures pipeline overhead only. Real Deepgram/Groq
  latency is NOT measured here (needs API keys and network); the 1.5 s budget check is therefore not
  evidence that real calls meet the budget.
- Utterances are synthetic text (no ASR errors), written by the developer, n=160.
  Intent routing is keyword/FAQ-overlap based; "other" turns go to the LLM, which is mocked.
- Booking success covers only well-formed requests on valid slots, one fixed clock (2026-10-26T04:30:00.000Z).
