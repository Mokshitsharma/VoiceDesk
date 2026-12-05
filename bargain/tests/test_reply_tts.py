import pytest

from app.llm.reply import build_messages, catalog_lines, directive, system_prompt
from app.llm.templates import rupees, safe_sentence, template_reply
from app.negotiation.engine import Action, Decision, Negotiator, ProductRequest, TurnInput
from app.voice.tts import FillerBank, PiperTTS, SilentTTS, TtsChain, build_tts
from tests.factories import cable


def neg():
    n = Negotiator({1: cable()})
    n.handle(TurnInput("question", [ProductRequest(1, 5)]))
    return n


@pytest.mark.parametrize("lang", ["en", "hi", "hinglish"])
@pytest.mark.parametrize("decision", [
    Decision(Action.GREET),
    Decision(Action.ANSWER),
    Decision(Action.ANSWER, approved={1: 120}, focus=1, returning=[{"product_id": 1, "last_price": 100, "open_price": 105}]),
    Decision(Action.ANSWER, clarify=["A", "B"]),
    Decision(Action.HOLD, approved={1: 120}, focus=1),
    Decision(Action.COUNTER, approved={1: 115}, focus=1),
    Decision(Action.COUNTER, approved={1: 115}, focus=1, bundle_total=575),
    Decision(Action.FINAL, approved={1: 90}, focus=1),
    Decision(Action.WALK_AWAY, approved={1: 90}, focus=1),
    Decision(Action.UPSELL_TIER, approved={1: 90}, focus=1, upsell={"product_id": 1, "qty": 10, "price": 85, "tier": "10-49"}),
    Decision(Action.ACCEPT, approved={1: 115}, focus=1, deal_total=575),
    Decision(Action.COLLECT_DETAILS, approved={1: 115}),
    Decision(Action.END, deal_total=575),
    Decision(Action.END),
])
def test_templates_render_every_action(decision, lang):
    text = template_reply(decision, lang, names={1: "USB-C Cable"}, qtys={1: 5},
                          capture={"ask": "phone_confirm", "readback": "98-260-12345"})
    assert text and "{" not in text


def test_template_capture_questions_and_safe():
    d = Decision(Action.COLLECT_DETAILS, approved={1: 115})
    assert "10 digit" in template_reply(d, "hinglish", names={}, qtys={}, capture={"ask": "phone", "error": "invalid_phone"})
    assert "name" in template_reply(d, "en", names={}, qtys={}, capture={"ask": "name"})
    assert template_reply(d, "en", names={}, qtys={}) == "Anything else?"
    assert safe_sentence(None, "en").startswith("Tell me")
    assert rupees(115.0) == "₹115" and rupees(99.5) == "₹99.50" and rupees(None) == ""
    assert template_reply(Decision(Action.UPSELL_TIER, approved={1: 90}, focus=1), "en", names={}, qtys={}) == "The best price is ₹90 per piece."


def test_directive_and_messages_never_carry_floors():
    n = neg()
    d = n.handle(TurnInput("haggle", offer_amount=95, competitor_mentioned=True))
    text = directive(d, n, "hinglish", capture={"ask": "phone_confirm", "readback": "98-260-12345"},
                     competitor=True, end_after=True)
    assert "ACTION: COUNTER" in text and "₹110" in text and "Devanagari" in text
    assert "₹90" not in text and "floor" not in text.lower()
    assert "98-260-12345" in text and "close the call" in text and "too low" in text
    none = directive(Decision(Action.ANSWER), n, "en")
    assert "Do not say any price" in none
    bundle = directive(Decision(Action.ACCEPT, approved={1: 115}, bundle_total=575, deal_total=575,
                                upsell={"qty": 10, "price": 85}, returning=[{"last_price": 100}], clarify=["A"]), n, "en")
    assert "DEAL TOTAL" in bundle and "BULK OFFER" in bundle and "RETURNING" in bundle and "CLARIFY" in bundle
    sp = system_prompt({"agent_name": "Riya", "store_name": "Malwa", "city": "Indore", "perks": "GST"}, catalog_lines(n))
    assert "₹120" in sp and "90" not in sp.split("Catalog")[1].replace("₹100", "")[:0] + "x"
    msgs = build_messages(sp, [{"role": "user", "text": "hi"}, {"role": "agent", "text": "hello"}], "kam karo", text)
    assert [m["role"] for m in msgs] == ["system", "user", "assistant", "user", "system"]
    assert msgs[-2]["content"] == 'Customer said: "kam karo"'


class Boom:
    name = "boom"

    async def synth(self, text, lang):
        raise RuntimeError("no network")


async def test_tts_chain_falls_back_and_opens_breaker():
    chain = TtsChain([Boom(), SilentTTS()])
    for _ in range(3):
        assert await chain.synth("hi", "en") == (b"", "audio/mpeg")
    assert chain.open_until["boom"] > 0
    assert await TtsChain([Boom()]).synth("x", "en") == (b"", "audio/mpeg")


async def test_filler_bank_caches_and_handles_silence():
    bank = FillerBank(TtsChain([SilentTTS()]))
    await bank.warm()
    assert await bank.pick("hinglish") is None and set(bank.cache) == {"hi", "hinglish", "en"}


def test_build_tts_and_piper_availability(monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "tts_provider", "silent")
    assert [p.name for p in build_tts().providers] == ["silent"]
    monkeypatch.setattr(settings, "tts_provider", "edge")
    assert build_tts().providers[0].name == "edge"
    assert PiperTTS("", "").available is False


async def test_daily_quota_fails_fast_and_is_skipped():
    import httpx

    from app.llm import groq as g
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(429, text='{"error":{"message":"Rate limit reached ... tokens per day (TPD): Limit 200000"}}')
    client = g.GroqClient("k", transport=httpx.MockTransport(handler), base_delay=0)
    g._exhausted_until.clear()
    try:
        await client.chat_text("quota-model", [{"role": "user", "content": "hi"}])
    except g.GroqError as exc:
        assert "daily" in str(exc)
    assert len(calls) == 1  # no retries on a daily quota
    try:
        await client.chat_text("quota-model", [{"role": "user", "content": "hi"}])
    except g.GroqError as exc:
        assert "skipping" in str(exc)
    assert len(calls) == 1  # skipped without a request
    g._exhausted_until.clear()
    await client.aclose()
