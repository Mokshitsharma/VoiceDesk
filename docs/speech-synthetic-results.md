# Speech-to-text results: synthetic voices, not real people

23 December 2026. 59 recordings of 20 scripted lines, spoken by 20 Microsoft Edge machine voices (Indian, US, UK,
African, Asian and Pacific English), transcribed once with the live model (`whisper-large-v3-turbo`, language set to English).
Machine voices speak clearly and evenly, so expect real callers on real phones to do worse. This is not evidence about real users;
[speech-evaluation.md](speech-evaluation.md) says how to measure them.

## What the errors were

- Most of the 6.0% is writing, not hearing: "kg" written as "kilograms", "6" as "six", "27000" as "27,000".
- The numbers check in `eval/speech.mjs` said 32 of 35 lines. The other three were "six" for 6 (twice) and `980-001-2345` for
  a phone number. The parser reads all three correctly, so in this set no number reached the shop wrong.
- Words really heard wrong: "toor dal" as "tuadal" and "toadal" (the two African-English voices below), "will" as "would", "bill" as "belt".
- With one to three lines per voice, the per-voice rows only show where to look. They do not rank accents.

## What was fixed in the parser

The parser kept the caller's meaning on 55 of 59 lines before the fixes and 57 of 59 after. The second number is on
the same lines the problems were found in, so it shows the fixes work, not how new lines will do.

- "43-inch TV" was read as 43 pieces. Sizes and percentages are no longer quantities.
- Plural product names ("6 ceiling fans", "two TVs") were not recognised at all, from either text. "How much for 6 fans" was read as an offer of ₹6.
- Phone numbers with dots or brackets, and "double zero" / "triple nine".
- "Half a quintal", "a ton", "two dozen", "89 point 5".
- A product word one letter wrong ("basmathi", "tuadal"). Two letters wrong ("toadal") is still missed.

## Numbers

59 lines, 20 voices. Intervals are 95%, resampled by voice.

- Raw word error rate: 6.0% [3.4% to 9.2%]
- Words heard wrong, after writing units and small numbers one way: 1.3% [0.0% to 2.9%]
- Meaning kept (same item, quantity, offer, phone and intent read by the parser): 57 of 59, 96.6% [88.3% to 99.6%, exact, lines treated as independent]

| Noise | Lines | Raw errors | Words heard wrong | Meaning kept |
|---|---|---|---|---|
| clean | 38 | 21/324 (6.5%) | 4/324 (1.2%) | 36/38 |
| pink noise, 10 dB below the voice | 21 | 7/145 (4.8%) | 2/145 (1.4%) | 21/21 |

| Numbers in the line | Lines | Raw errors | Words heard wrong | Meaning kept |
|---|---|---|---|---|
| phone number | 1 | 3/9 (33.3%) | 0/9 (0.0%) | 1/1 |
| price | 12 | 1/80 (1.3%) | 0/80 (0.0%) | 12/12 |
| price and quantity | 5 | 4/44 (9.1%) | 1/44 (2.3%) | 5/5 |
| quantity | 15 | 19/154 (12.3%) | 4/154 (2.6%) | 13/15 |
| size in a name (43 inch) | 2 | 0/18 (0.0%) | 0/18 (0.0%) | 2/2 |
| none | 24 | 1/164 (0.6%) | 1/164 (0.6%) | 24/24 |

| Voice | Lines | Raw errors | Words heard wrong | Meaning kept |
|---|---|---|---|---|
| en-AU-NatashaNeural | 3 | 1/25 (4.0%) | 0/25 (0.0%) | 3/3 |
| en-CA-LiamNeural | 3 | 1/22 (4.5%) | 0/22 (0.0%) | 3/3 |
| en-GB-RyanNeural | 3 | 0/23 (0.0%) | 0/23 (0.0%) | 3/3 |
| en-GB-SoniaNeural | 3 | 1/21 (4.8%) | 0/21 (0.0%) | 3/3 |
| en-HK-YanNeural | 3 | 1/21 (4.8%) | 0/21 (0.0%) | 3/3 |
| en-IE-ConnorNeural | 3 | 1/25 (4.0%) | 0/25 (0.0%) | 3/3 |
| en-IN-PrabhatNeural | 3 | 1/22 (4.5%) | 0/22 (0.0%) | 3/3 |
| en-KE-AsiliaNeural | 3 | 8/32 (25.0%) | 2/32 (6.3%) | 2/3 |
| en-NG-AbeoNeural | 3 | 3/27 (11.1%) | 3/27 (11.1%) | 2/3 |
| en-NG-EzinneNeural | 3 | 0/22 (0.0%) | 0/22 (0.0%) | 3/3 |
| en-NZ-MollyNeural | 3 | 1/23 (4.3%) | 0/23 (0.0%) | 3/3 |
| en-PH-JamesNeural | 3 | 2/28 (7.1%) | 0/28 (0.0%) | 3/3 |
| en-SG-LunaNeural | 3 | 1/22 (4.5%) | 0/22 (0.0%) | 3/3 |
| en-SG-WayneNeural | 3 | 2/23 (8.7%) | 0/23 (0.0%) | 3/3 |
| en-TZ-ElimuNeural | 3 | 0/23 (0.0%) | 0/23 (0.0%) | 3/3 |
| en-US-GuyNeural | 3 | 0/22 (0.0%) | 0/22 (0.0%) | 3/3 |
| en-US-JennyNeural | 3 | 0/21 (0.0%) | 0/21 (0.0%) | 3/3 |
| en-ZA-LukeNeural | 3 | 1/21 (4.8%) | 1/21 (4.8%) | 3/3 |
| hi-IN-MadhurNeural | 2 | 2/19 (10.5%) | 0/19 (0.0%) | 2/2 |
| hi-IN-SwaraNeural | 3 | 2/27 (7.4%) | 0/27 (0.0%) | 3/3 |

Lines with a word heard wrong or a changed meaning:

- en-KE-AsiliaNeural: "I want 30 kg of toor dal and 50 kg of wheat flour." heard as "I want 30 kilograms of tuadal and 50 kilograms of wheat flour." (**meaning changed**)
- en-NG-AbeoNeural: "I want 30 kg of toor dal and 50 kg of wheat flour." heard as "I want 30 kg of toadal and 50 kg of wheat flour." (**meaning changed**)
- en-NG-AbeoNeural, noise: "I will take 3 at 3300 each." heard as "I would take 3 at 3300 each."
- en-ZA-LukeNeural, noise: "Please remove the soap from my bill." heard as "Please remove the soap from my belt."

Made by `node eval/speech-errors.mjs <folder>`. The recordings are not in the repository.
