import httpx
import pytest

from app.catalog import load_catalog
from app.llm.extract import Catalog, Extraction, _clean, extract, rule_extract, to_turn_input
from app.llm.groq import GroqClient, GroqError
from tests.fakes import FakeGroq, ext


@pytest.fixture
def catalog(seeded):
    return Catalog(load_catalog(seeded))


def name_of(catalog, pid):
    return catalog.products[pid].name


@pytest.mark.parametrize("spoken,expected", [
    ("type c cable", "USB-C to USB-C Cable 1m 60W"),
    ("20 watt charger", "20W PD Type-C Charger"),
    ("neckband", "Bluetooth Neckband 30h"),
    ("20000 power bank", "Power Bank 20000mAh 22.5W"),
    ("tempered glass", "Tempered Glass 9H"),
    ("anc buds", "TWS Earbuds ANC"),
])
def test_catalog_match(catalog, spoken, expected):
    pid, clarify = catalog.match(spoken)
    assert pid is not None and name_of(catalog, pid) == expected and clarify == []


def test_catalog_ambiguous_asks(catalog):
    pid, clarify = catalog.match("power bank")
    assert pid is None and len(clarify) >= 2 and all("Power Bank" in c for c in clarify[:2])


def test_catalog_unknown_gives_suggestions(catalog):
    pid, clarify = catalog.match("smart watch strap")
    assert pid is None and clarify
    assert catalog.match("")[0] is None


def test_rule_extract_hinglish_bulk(catalog):
    e = rule_extract("bhai neckband 100 piece ka 300 laga do", catalog)
    assert e.intent == "haggle" and e.offer_amount == 300
    assert e.products == [{"name_spoken": "Bluetooth Neckband 30h", "qty": 100}]


@pytest.mark.parametrize("text,intent", [
    ("ok done, pack kar do", "accept"), ("nahi chahiye", "reject"), ("chalo bye", "bye"),
    ("earbuds kitne ke hain?", "question"), ("thoda kam karo", "haggle"), ("hello", "other"),
])
def test_rule_extract_intents(catalog, text, intent):
    assert rule_extract(text, catalog).intent == intent


def test_rule_extract_competitor_quote_is_not_an_offer(catalog):
    e = rule_extract("Amazon pe 380 hai", catalog)
    assert e.competitor_mentioned and e.offer_amount is None and e.objection_type == "competitor"
    e = rule_extract("Amazon pe 380 hai, 380 mein do", catalog)
    assert e.offer_amount == 380


def test_rule_extract_ignores_spec_numbers(catalog):
    e = rule_extract("bhai 20 watt charger 50 piece ka kya rate hai?", catalog)
    assert e.offer_amount is None and e.intent == "question"
    assert e.products == [{"name_spoken": "20W PD Type-C Charger", "qty": 50}]


def test_rule_extract_total_and_qty_only(catalog):
    e = rule_extract("sab milake 5000 final", catalog)
    assert e.offer_is_total and e.offer_amount == 5000
    e = rule_extract("50 pcs chahiye", catalog)
    assert e.products == [{"name_spoken": "", "qty": 50}]


def test_clean_sanitises_model_output():
    e = _clean({"intent": "HAGGLE", "products": [{"name_spoken": "cable", "qty": "सौ"}, "junk", {"name_spoken": ""}],
                "offer_amount": "साढ़े चार सौ", "offer_is_total": 0, "objection_type": "weird",
                "customer_fields": {"name": "Imran", "phone": None, "evil": "x"}}, "llm")
    assert e.intent == "haggle" and e.products == [{"name_spoken": "cable", "qty": 100}]
    assert e.offer_amount == 450 and e.objection_type == "none" and e.customer_fields == {"name": "Imran"}
    assert _clean({"intent": "dance", "customer_fields": "x"}, "llm").intent == "other"


def test_to_turn_input_maps_and_clarifies(catalog):
    e = Extraction(intent="question", products=[{"name_spoken": "power bank", "qty": 10}])
    ti = to_turn_input(e, catalog, focus=None)
    assert ti.products == [] and ti.clarify
    e = Extraction(intent="haggle", products=[{"name_spoken": "", "qty": 60}], offer_amount=90)
    ti = to_turn_input(e, catalog, focus=3)
    assert ti.products[0].product_id == 3 and ti.products[0].qty == 60
    assert to_turn_input(e, catalog, focus=None).products == []


async def test_extract_uses_llm_then_falls_back(catalog):
    fake = FakeGroq(extractions=[ext("haggle", [{"name_spoken": "type c cable", "qty": 50}], offer=90)])
    e = await extract("type c 50 piece 90 mein", [{"role": "agent", "text": "hi"}], fake, catalog)
    assert e.source == "llm" and e.offer_amount == 90

    class Broken(FakeGroq):
        async def chat_json(self, *a, **k):
            raise GroqError("down")
    e = await extract("thoda kam karo", [], Broken(), catalog)
    assert e.source == "rules" and e.intent == "haggle"
    assert (await extract("thoda kam karo", [], None, catalog)).source == "rules"


def _client(handler):
    return GroqClient("k", transport=httpx.MockTransport(handler), base_delay=0.0)


async def test_groq_backoff_on_429_then_success():
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) < 3:
            return httpx.Response(429, headers={"retry-after": "0"}, text="slow down")
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"intent": "accept"}'}}]})
    client = _client(handler)
    assert await client.chat_json("m", []) == {"intent": "accept"}
    assert len(calls) == 3
    await client.aclose()


async def test_groq_gives_up_and_raises():
    client = GroqClient("k", transport=httpx.MockTransport(lambda r: httpx.Response(503)), base_delay=0.0, max_retries=1)
    with pytest.raises(GroqError):
        await client.chat_json("m", [])
    bad = _client(lambda r: httpx.Response(400, text="bad"))
    with pytest.raises(GroqError):
        await bad.chat_text("m", [])
    junk = _client(lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "not json"}}]}))
    with pytest.raises(GroqError):
        await junk.chat_json("m", [])


async def test_groq_stream_and_transcribe():
    sse = 'data: {"choices":[{"delta":{"content":"ठीक "}}]}\n\ndata: {"choices":[{"delta":{}}]}\n\ndata: junk\n\n' \
          'data: {"choices":[{"delta":{"content":"है।"}}]}\n\ndata: [DONE]\n\n'

    def handler(request):
        if request.url.path.endswith("/audio/transcriptions"):
            assert b"whisper-large-v3-turbo" in request.content
            return httpx.Response(200, json={"text": " bhai rate? ", "language": "hindi"})
        return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})
    client = _client(handler)
    assert [d async for d in client.chat_stream("m", [])] == ["ठीक ", "है।"]
    assert await client.transcribe(b"RIFF") == ("bhai rate?", "hindi")
    assert client.enabled and not GroqClient("").enabled
    await client.aclose()


async def test_groq_stream_retries_429():
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) == 1:
            return httpx.Response(429, headers={"retry-after": "bad"})
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
    client = _client(handler)
    assert [d async for d in client.chat_stream("m", [])] == ["ok"]
    err = _client(lambda r: httpx.Response(401, text="no key"))
    with pytest.raises(GroqError):
        [d async for d in err.chat_stream("m", [])]
