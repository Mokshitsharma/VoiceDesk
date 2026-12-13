---
title: VoiceDesk Voice
emoji: 🗣️
colorFrom: red
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
license: other
short_description: Hindi voice (Piper rohan) for the VoiceDesk demo
---

# VoiceDesk voice (Piper, hi_IN rohan)

A tiny text-to-speech service for the VoiceDesk call demo: one male Indian Hindi voice,
[Piper](https://github.com/OHF-Voice/piper1-gpl) `hi_IN-rohan-medium`, on a free Hugging Face Space.

- `POST /tts` with `{"text": "बासमती चावल का रेट ₹2300 प्रति बोरी है।", "length_scale": 1.0}` and the
  header `X-TTS-Key` returns an MP3. `length_scale` above 1 is slower, below 1 quicker (0.7–1.4).
- `GET /healthz` says it is up (and wakes a sleeping Space).

Set the Space secret `TTS_KEY` to a long random string and give the same value to the VoiceDesk
server as `PIPER_TTS_KEY`. Without it every request is refused.

The voice reads Devanagari Hindi well; English and Roman-script Hindi do not sound right, so the
VoiceDesk server sends only Devanagari sentences here. Voice data: IIT Madras Indic TTS (Hindi male),
under its licence (non-commercial use).
