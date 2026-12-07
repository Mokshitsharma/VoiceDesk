"""Live-call speed and Indian-market STT precision: fast STT fallback, noise filter, catalog prompt, extraction deadline."""
import asyncio

import httpx

from app.llm import extract as ex
from app.llm.extract import Catalog
from app.llm.groq import PROMPT_MAX_CHARS, GroqClient, _speech_text, whisper_prompt


def test_noise_and_hallucinations_are_dropped():
    assert _speech_text({"text": " Thank you. "}) == ""
    assert _speech_text({"text": "धन्यवाद।"}) == ""
    noisy = {"text": "x", "segments": [{"text": "Thanks for watching", "no_speech_prob": 0.9, "avg_logprob": -1.2},
                                       {"text": "250 में दो", "no_speech_prob": 0.1, "avg_logprob": -0.3}]}
    assert _speech_text(noisy) == "250 में दो"
    assert _speech_text({"text": "bhai thank you, 50 piece dena"}) == "bhai thank you, 50 piece dena"


def test_prompt_carries_catalog_names_within_limit():
    prompt = whisper_prompt(["Type-C Fast Cable 1m", "Boat-style TWS Earbuds Basic"])
    assert "TWS Earbuds Basic" in prompt and "₹250" in prompt
    assert len(whisper_prompt([f"Product number {i}" for i in range(200)])) <= PROMPT_MAX_CHARS


async def test_stt_falls_back_to_second_model_without_long_backoff():
    seen = []

    def handler(request):
        turbo = b"whisper-large-v3-turbo" in request.content
        seen.append("turbo" if turbo else "large")
        if not turbo:  # primary model rate-limited with a long retry-after
            return httpx.Response(429, headers={"retry-after": "30"}, text="rate limit")
        return httpx.Response(200, json={"text": "ढाई सौ में दो", "language": "hindi"})

    client = GroqClient("k", transport=httpx.MockTransport(handler))
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    assert await client.transcribe(b"RIFF", prompt="p") == ("ढाई सौ में दो", "hindi")
    assert loop.time() - t0 < 2.0  # retry-after: 30 is capped for live STT
    assert seen == ["large", "large", "turbo"]
    await client.aclose()


async def test_slow_extraction_falls_back_to_rules(monkeypatch):
    class Slow:
        enabled = True

        async def chat_json(self, *a, **k):
            await asyncio.sleep(5)

    monkeypatch.setattr(ex.settings, "extract_timeout_s", 0.3)
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    out = await ex.extract("bhai 20 watt charger ka rate kya hai", [], Slow(), Catalog({}))
    assert out.source == "rules" and loop.time() - t0 < 1.0


def test_fraction_before_digit_hundreds():
    from app.llm.numbers import find_numbers
    cases = {"साढ़े 300 last है": 350, "सवा 200 में": 225, "पौने 400": 375, "साढ़े 3000": 3500, "साढ़े 4": 4.5}
    for text, want in cases.items():
        assert [h.value for h in find_numbers(text)] == [want], text
