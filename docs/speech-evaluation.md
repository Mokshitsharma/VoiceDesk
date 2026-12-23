# Measuring speech accuracy and task completion

Not measured with real people yet (machine voices: [speech-synthetic-results.md](speech-synthetic-results.md)). The numbers in the README come from scripted buyers and a machine voice; this page says how
to measure with real people, and `backend/eval/speech.mjs` does the arithmetic.

## 1. Collect

- **Utterances:** aim for 200-300 short lines from at least 20 people, on their own phones and laptops, in
  ordinary rooms. Give each person situations ("ask the rate for 100 kg of rice, then offer less"), not lines to
  read out. Include quantities and prices. Save each line as mono 16-bit 16 kHz WAV, for example
  `ffmpeg -i in.m4a -ac 1 -ar 16000 -c:a pcm_s16le u001.wav`; at most 30 seconds each.
- **Calls:** aim for 100 complete calls to the demo. Write down the task before the call starts.
- Ask each person for permission to record, and use a code (`p01`) instead of a name. Keep the folder in
  `backend/eval/recordings/`: git ignores it. `--transcribe` sends the audio to Groq, so say that too.
- The live demo is English only, so collect English. Measure other languages separately.

## 2. Write down what happened

`utterances.csv`: `file,speaker,reference,hypothesis,source`

- `reference`: what the person really said, typed by a human listener who has not seen the transcript. Write
  numbers as digits (`89`, `1200`), the way Whisper usually does.
- `hypothesis`: leave empty; the script fills it. `source`: `real`.

`calls.csv`: `call_id,caller,task,completed,notes,source`

- `completed`: `yes` only if the caller got what the task asked for: right item, right quantity, a price or a
  booking as asked, without help. Hang-ups, crashes and wrong orders are `no`. Decide this rule before
  listening, and include every call.

## 3. Run

```bash
cd backend
node eval/speech.mjs eval/recordings --transcribe   # fills hypotheses with the live speech-to-text, then scores
node eval/speech.mjs eval/recordings                # scores again, offline
```

Groq bills each request as at least 10 seconds of audio, so 300 lines use about 3,000 of the 28,800 free audio
seconds a day, which the live demo shares. If the limit is reached the script stops, keeps what it has, and
continues on the next run.

## What the numbers mean

- **Word error rate** = (wrong + missing + extra words) / words really said. Lower case, punctuation and
  thousands commas are ignored; `ninety` against `90` counts as an error. An utterance the speech-to-text drops
  counts as every word missing. The interval resamples speakers, not lines.
- **Numbers all right**: of the lines whose reference has digits, how many had every number right. One wrong
  digit changes a price, so read this next to the word error rate.
- **Task completion**: calls marked `yes` out of all calls, with an exact 95% interval.

Do not tune the prompt or thresholds on these recordings and then quote the same recordings as proof.

`backend/eval/fixtures/speech-synthetic/` holds four made-up lines and three made-up calls that only test the
script. The report starts with "NOT A RESULT" whenever a row is not marked `real`.
