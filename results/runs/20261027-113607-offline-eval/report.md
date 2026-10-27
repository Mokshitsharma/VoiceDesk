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
| Escalation precision (exact CP) | 13 | 1.000 [0.753, 1.000] |
| Booking success (valid requests) | 40 | 0.750 [0.625, 0.875] |
| Zero-LLM fast-path share (labelled set) | 160 | 0.556 [0.475, 0.631] |
| Pipeline overhead total p50 / p95 / p99 ms (mock providers) | 220 | 0.18 [0.18, 0.19] / 0.46 [0.37, 0.53] / 1.86 [0.53, 3.10] |
| Turns within 1500 ms budget (mock providers, exact CP) | 220 | 1.000 [0.983, 1.000] |
| Zero-LLM fast-path share (scripted turns) | 220 | 0.423 [0.345, 0.505] |

## Confusion matrix (rows = label)

| label \ predicted | faq | booking | escalation | other |
|---|---|---|---|---|
| faq | 33 | 2 | 0 | 15 |
| booking | 4 | 26 | 0 | 15 |
| escalation | 2 | 0 | 13 | 20 |
| other | 7 | 0 | 0 | 23 |

## Per-stage latency (ms, p50 / p95 / p99)

- stt_ms: 0.03 [0.03, 0.03] / 0.06 [0.05, 0.07] / 0.15 [0.06, 0.53]
- llm_ms: 0.12 [0.12, 0.12] / 0.32 [0.22, 0.39] / 1.74 [0.37, 2.98]
- tts_ms: 0.04 [0.03, 0.04] / 0.08 [0.06, 0.10] / 0.15 [0.10, 0.29]
- total_ms: 0.18 [0.18, 0.19] / 0.46 [0.37, 0.53] / 1.86 [0.53, 3.10]

Booking phrasings that failed: Thursday at 5 in the evening; wednesday at half past ten.

## Limitations

- Latency uses in-process mock providers, so it measures pipeline overhead only. Real Deepgram/Groq
  latency is NOT measured here (needs API keys and network); the 1.5 s budget check is therefore not
  evidence that real calls meet the budget.
- Utterances are synthetic text (no ASR errors), written by the developer, n=160.
  Intent routing is keyword/FAQ-overlap based; "other" turns go to the LLM, which is mocked.
- Booking success covers only well-formed requests on valid slots, one fixed clock (2026-10-26T04:30:00.000Z).
