"""Fast mode: price moves are spoken from hand-written Hinglish lines, no reply-LLM wait; calls are recorded."""
import re

import pytest

from app.config import settings
from app.llm import human
from app.llm.lang import LANGUAGE_RULES, latinize_english
from app.voice.tts import TtsChain
from tests.fakes import FakeGroq, FakeTTS, ext
from tests.test_session import make


@pytest.fixture
def fast(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "reply_mode", "fast")
    monkeypatch.setattr(settings, "recordings_dir", tmp_path)
    return tmp_path


STAND = [{"name_spoken": "foldable mobile stand", "qty": 20}]


async def test_user_chat_bargains_profit_first_without_llm_or_guard(seeded, fast):
    # the buyer's chat: ask list price, then 80, 65, 65, 65 -> we never jump to their number
    fake = FakeGroq(extractions=[ext("question", STAND), ext("haggle", offer=80), ext("haggle", offer=65),
                                 ext("haggle", offer=65), ext("haggle", offer=65)],
                    replies=["Namaste."])
    s, _ = make(groq=fake)
    await s.open()
    r = await s.handle_text("मुझे foldable mobile stand चाहिए 20 piece, rate क्या है?")
    ask = r.decision.approved[r.decision.focus]
    prices = [ask]
    for line in ["बाहर 80 में मिल रहा है, 80 कर दो", "65 तक done कर दीजिए", "नहीं, 65 में ही चाहिए", "65 से ज़्यादा नहीं दूँगा"]:
        r = await s.handle_text(line)
        assert r.guard_triggered == 0, r.text
        prices.append(r.decision.approved[r.decision.focus])
    assert prices == sorted(prices, reverse=True) and prices[-1] >= 65
    assert prices == [85, 83, 74, 70, 65]
    assert all(p > 65 for p in prices[:-1])  # 65 only once the buyer held it through counters
    assert fake.stream_calls == []  # greeting and every price move were instant
    assert all(re.search(r"[a-zA-Z]", t["text"]) for t in s.transcript if t["role"] == "agent")  # Hinglish mix


async def test_open_question_still_uses_llm(seeded, fast):
    fake = FakeGroq(extractions=[ext("question", STAND), ext("question")],
                    replies=["Delivery Indore में आज ही हो जाएगी sir."])
    s, _ = make(groq=fake)
    await s.open()
    await s.handle_text("foldable mobile stand 20 piece")
    r = await s.handle_text("delivery kab tak hogi?")
    assert "Delivery" in r.text and len(fake.stream_calls) == 1  # only the open question


async def test_every_spoken_clip_is_recorded(seeded, fast):
    tts = FakeTTS()
    fake = FakeGroq(transcripts=[("foldable mobile stand 20 piece", "hi")], extractions=[ext("question", STAND)])
    s, _ = make(groq=fake, tts=TtsChain([tts]))
    await s.open()
    await s.handle_audio(b"RIFFcaller")
    files = sorted(p.name for p in (fast / s.id).iterdir())
    assert any(f.endswith("-caller.wav") for f in files) and sum(f.endswith("-agent.mp3") for f in files) >= 2
    assert (fast / s.id / next(f for f in files if f.endswith("caller.wav"))).read_bytes() == b"RIFFcaller"


async def test_simulator_calls_are_not_recorded(seeded, fast):
    tts = FakeTTS()
    s, _ = make(groq=FakeGroq(), tts=TtsChain([tts]), source="sim")
    await s.open()
    assert not (fast / s.id).exists()


def test_hindi_rule_is_hinglish_and_devanagari_english_is_latinized():
    assert "Hinglish" in LANGUAGE_RULES["hi"] and "NOT pure" in LANGUAGE_RULES["hi"]
    assert latinize_english("बोलिए ऑर्डर कन्फर्म करें? ओरिजिनल स्टॉक है सर") == "बोलिए order confirm करें? original stock है sir"
    assert latinize_english("बिलकुल") == "बिलकुल"  # 'बिल' inside a Hindi word stays


def test_every_line_has_its_price_slot():
    for name in ("COUNTER_WITH_OFFER", "COUNTER_INSIST", "COUNTER_BELOW_FLOOR", "COUNTER_VAGUE", "FINAL", "WALK_AWAY",
                 "HOLD", "HOLD_COMPETITOR", "ACCEPT", "ACCEPT_GAVE_IN"):
        for line in getattr(human, name) + human.EN[name]:
            assert "{p}" in line, line


def _catalog(seeded):
    from app.llm.extract import Catalog
    from app.catalog import load_catalog
    return Catalog(load_catalog(seeded))


@pytest.mark.parametrize("line,intent,offer", [("65 में दे दो", "haggle", 65), ("ok done", "accept", None),
                                               ("थोड़ा कम करो", "haggle", None), ("nahi chahiye bye", "bye", None)])
def test_quick_extract_reads_short_bargaining_lines(seeded, line, intent, offer):
    from app.llm.extract import quick_extract
    q = quick_extract(line, _catalog(seeded), has_focus=True)
    assert q is not None and q.intent == intent and q.offer_amount == offer and q.source == "rules-fast"


@pytest.mark.parametrize("line,focus", [("65 में दे दो", False), ("20W charger 250 mein do", True),
                                        ("Amazon pe 380 hai", True), ("तुम्हारी company fraud है", True),
                                        ("delivery kab tak hogi?", True)])
def test_quick_extract_leaves_harder_lines_to_the_model(seeded, line, focus):
    from app.llm.extract import quick_extract
    assert quick_extract(line, _catalog(seeded), has_focus=focus) is None


async def test_extraction_falls_back_to_second_model(seeded, monkeypatch):
    from app.llm.extract import extract
    from app.llm.groq import GroqError

    class Flaky(FakeGroq):
        async def chat_json(self, model, messages, **kw):
            if model == settings.extract_model:
                raise GroqError("daily quota")
            return await super().chat_json(model, messages, **kw)

    fake = Flaky(extractions=[ext("question", STAND)])
    e = await extract("foldable mobile stand 20 piece kitne ka", [], fake, _catalog(seeded))
    assert e.source == "llm" and e.products[0]["name_spoken"] == "foldable mobile stand"
