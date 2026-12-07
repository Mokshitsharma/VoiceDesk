"""Scripted stand-ins for Groq and TTS."""
import asyncio


class FakeGroq:
    enabled = True

    def __init__(self, extractions=None, replies=None, transcripts=None, stream_delay=0.0):
        self.extractions = list(extractions or [])
        self.replies = list(replies or [])
        self.transcripts = list(transcripts or [])
        self.stream_delay = stream_delay
        self.json_calls = []
        self.stream_calls = []

    async def chat_json(self, model, messages, **kw):
        self.json_calls.append(messages)
        return self.extractions.pop(0) if self.extractions else {"intent": "other"}

    async def chat_text(self, model, messages, **kw):
        return self.replies.pop(0) if self.replies else "ok"

    async def chat_stream(self, model, messages, **kw):
        self.stream_calls.append(messages)
        text = self.replies.pop(0) if self.replies else "ठीक है sir."
        for i in range(0, len(text), 7):
            if self.stream_delay:
                await asyncio.sleep(self.stream_delay)
            yield text[i:i + 7]

    async def aclose(self):
        return None

    async def transcribe(self, wav, model=None, prompt=None):
        return self.transcripts.pop(0) if self.transcripts else ("", None)


class FakeTTS:
    name = "fake"
    def __init__(self, delay=0.0):
        self.calls = []
        self.delay = delay

    async def synth(self, text, lang):
        if self.delay:
            await asyncio.sleep(self.delay)
        self.calls.append((text, lang))
        return f"MP3:{text}".encode(), "audio/mpeg"


def ext(intent="other", products=None, offer=None, total=False, fields=None, competitor=False, objection="none"):
    return {"intent": intent, "products": products or [], "offer_amount": offer, "offer_is_total": total,
            "competitor_mentioned": competitor, "objection_type": objection, "customer_fields": fields or {}}
