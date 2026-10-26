---
title: VoiceDesk AI Receptionist
emoji: 📞
colorFrom: purple
colorTo: pink
sdk: docker
app_port: 7860
pinned: false
short_description: Real-time AI voice receptionist that answers and books
---

# VoiceDesk: AI voice receptionist

Talk to "Demo Clinic" from your browser. VoiceDesk can:

- answer questions from the clinic's FAQ
- book an appointment from natural phrases like "next Tuesday at 4"
- hand off to a human when you ask for one

You can interrupt it mid-sentence, just like a real call.

**How it works:** your browser streams audio over a WebSocket. Deepgram turns speech into text, Groq generates the reply, and Deepgram Aura speaks it back.

Allow microphone access, then press **Call**. Headphones work best. Calls are rate-limited per visitor.

**Code:** [github.com/Mokshitsharma/VoiceDesk---AI-Voice-calling-agent](https://github.com/Mokshitsharma/VoiceDesk---AI-Voice-calling-agent)
