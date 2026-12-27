# VoiceDesk: research notes

Detailed results, scope and next steps. The overview is in the [README](../README.md).

## Known issues and what is not verified

- **Voice quality depends on the caller's browser.** Some browsers have no Hindi voice; the agent then
  answers in romanised Hinglish read by an English voice.
- **Nothing has been measured with real callers yet.** [`docs/tester-kit.md`](../docs/tester-kit.md) is ready for that.
  What exists is simulated:
  - 100 scripted callers a run, ten kinds of task, no speech recognition and a mock LLM
    (`node --import ./test/setup.mjs eval/simulated-callers.mjs --set B`). On phrases kept apart from the fixing, 59 of
    100 calls ended with the right order before the fixes and 93 of 100 the first time after them. Later runs score
    98-100, but by then those phrases had been seen.
  - 59 recordings by 20 machine voices: 6.0% raw word error rate, 95% CI 3.4-9.2%
    ([results](../docs/speech-synthetic-results.md)). [`docs/speech-evaluation.md`](../docs/speech-evaluation.md) says how
    to collect real recordings.
- **Whisper on real Hindi and Hinglish speech is not measured yet.** The scripted calls used the Windows
  English text-to-speech voice as the caller; on romanised Hinglish it produced "Shual Karate Kia Hai"
  for "chawal ka rate kya hai". Switch `GROQ_STT_MODEL` to `whisper-large-v3` if real callers show the
  same.
- **Barge-in thresholds** were tuned with a recorded caller in headless Edge, not with laptop speakers
  and a real room; the server logs the mic level whenever the caller talks over the agent without
  interrupting it, to tune `VAD_BROWSER_BARGE_IN_*`.
- Groq does not report daily tokens, so the server counts them; tokens used by other programs on the same
  key are not seen.
- The rule parser is keyword-based: unusual phrasing falls back to the LLM extractor or a clarifying
  question.
- Eval buyers are scripted bots.
- No English subtitle under Hindi captions: on Groq it would cost an extra LLM request per turn.
- Per-IP caps are easy to dodge with many IPs; the concurrency cap and the daily budgets are the real
  ceiling. One instance; keyed-call caps are per process.
