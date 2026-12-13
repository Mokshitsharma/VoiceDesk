---
title: VoiceDesk Bargaining Agent
emoji: 📞
colorFrom: purple
colorTo: pink
sdk: docker
app_port: 7860
pinned: false
short_description: Voice agent that haggles like an Indian wholesaler
---

# VoiceDesk: price-negotiation voice agent

Call "Malwa Wholesale Traders (demo)", a fictional Indore wholesaler, from your browser and
bargain over rice, atta, oil, sugar or dal in Hindi, English or Hinglish. The agent:

- quotes, counters in shrinking steps, offers bulk rates ("take 50 and I can do X")
- never goes below the floor price: a fixed engine sets every price, the AI only says it
- hands off to the owner when you ask for one

You can interrupt it mid-sentence, just like a real call.

**How it works:** your browser streams audio over a WebSocket. Groq Whisper turns speech into text,
the negotiation engine decides the price, an LLM on Groq phrases it, and your browser speaks it.

Allow microphone access, then press **Call the shop**. Headphones work best. Calls are capped at
90 seconds, 2 calls per network per hour, and a daily total.

**Code:** [github.com/Mokshitsharma/VoiceDesk](https://github.com/Mokshitsharma/VoiceDesk)
