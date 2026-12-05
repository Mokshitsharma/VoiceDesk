import pytest
from sqlalchemy import select

from app.catalog import load_catalog
from app.customers import (
    CaptureFlow, customers_csv, delete_customer, find_by_phone, last_deals_for, normalize_phone,
    phone_readback, record_visit, save_deal, search_customers, spoken_digits, upsert_customer, yes_no,
)
from app.models import Call, Customer, DealItem
from app.negotiation.engine import Negotiator, ProductRequest, TurnInput


@pytest.mark.parametrize("raw,expected", [
    ("9826012345", "+919826012345"),
    ("+91 98260 12345", "+919826012345"),
    ("098260-12345", "+919826012345"),
    ("919826012345", "+919826012345"),
    ("९८२६०१२३४५", "+919826012345"),
    ("nine eight two six zero one two three four five", "+919826012345"),
    ("नौ आठ दो छह शून्य एक दो तीन चार पांच", "+919826012345"),
    ("nine eight double two six zero one two three four", "+919822601234"),
    ("5826012345", None),
    ("98260", None),
    ("", None),
    (None, None),
    ("98260123456789", None),
])
def test_normalize_phone(raw, expected):
    assert normalize_phone(raw) == expected


def test_spoken_digits_keeps_numerals():
    assert spoken_digits("98 two six") == "9826"


def test_phone_readback():
    assert phone_readback("+919826012345") == "98-260-12345"


@pytest.mark.parametrize("text,expected", [
    ("haan sahi hai", True), ("हाँ जी", True), ("yes please", True), ("ok", True),
    ("nahi galat hai", False), ("नहीं", False), ("no", False), ("kal batata hoon", None), ("", None),
])
def test_yes_no(text, expected):
    assert yes_no(text) is expected


def test_capture_one_field_per_turn_with_readback_and_consent():
    flow = CaptureFlow()
    assert flow.start().ask == "name"
    assert flow.update("Imran", {"name": "Imran Khan"}).ask == "shop_name"
    assert flow.update("Khan Mobile Point").ask == "phone"
    step = flow.update("98260 12345")
    assert step.ask == "phone_confirm" and step.readback == "98-260-12345"
    assert flow.update("haan sahi hai").ask == "city"
    assert flow.update("Rajwada, Indore").ask == "consent"
    assert flow.update("haan kar lo").ask is None
    assert flow.done and flow.consent is True
    assert flow.data == {"name": "Imran Khan", "shop_name": "Khan Mobile Point", "phone": "+919826012345",
                         "city": "Rajwada, Indore"}


def test_capture_invalid_phone_reasks():
    flow = CaptureFlow(data={"name": "A", "shop_name": "B"})
    flow.start()
    step = flow.update("12345")
    assert step.ask == "phone" and step.error == "invalid_phone"


def test_capture_phone_correction():
    flow = CaptureFlow(data={"name": "A", "shop_name": "B"})
    flow.start()
    flow.update("9826012345")
    step = flow.update("nahi, 9826012346 hai")
    assert step.ask == "phone_confirm" and step.readback == "98-260-12346"
    assert flow.update("haan").ask == "city"


def test_capture_phone_denied_without_new_number_asks_again():
    flow = CaptureFlow(data={"name": "A", "shop_name": "B"})
    flow.start()
    flow.update("9826012345")
    assert flow.update("nahi").ask == "phone"


def test_capture_several_fields_at_once():
    flow = CaptureFlow()
    flow.start()
    step = flow.update("Imran, Khan Mobile, Rajwada", {"name": "Imran", "shop_name": "Khan Mobile", "city": "Rajwada"})
    assert step.ask == "phone"


def test_capture_consent_unclear_reasks_then_no():
    flow = CaptureFlow(data={"name": "A", "shop_name": "B", "phone": "+919826012345", "city": "C"}, phone_confirmed=True)
    assert flow.start().ask == "consent"
    assert flow.update("hmm").ask == "consent"
    assert flow.update("nahi").ask is None and flow.consent is False


def test_capture_free_text_strips_fillers_and_ignores_bare_yes():
    flow = CaptureFlow()
    flow.start()
    assert flow.update("haan").ask == "name"
    flow.update("mera naam Sunil hai")
    assert flow.data["name"] == "Sunil"


def test_capture_for_known_customer_skips_known_fields(seeded):
    cust = find_by_phone(seeded, "9826012345")
    flow = CaptureFlow.for_customer(cust)
    assert flow.start().ask is None and flow.consent is True


def test_capture_typed_phone_is_trusted():
    flow = CaptureFlow.for_customer(None, "98260 12345")
    flow.start()
    flow.update("Ravi")
    assert flow.update("Ravi Store").ask == "city"


def _deal(db):
    catalog = load_catalog(db)
    n = Negotiator(catalog)
    pid = next(iter(catalog))
    n.handle(TurnInput("question", [ProductRequest(pid, 12)]))
    n.handle(TurnInput("accept"))
    call = Call(id="c-1", outcome="deal", transcript=[{"role": "user", "text": "mera number 98-260-55555, naam Ravi"}])
    db.add(call)
    db.flush()
    return n, call


def test_upsert_saves_only_with_consent(seeded):
    flow = CaptureFlow(data={"name": "Ravi", "phone": "+919826055555"}, consent=False)
    assert upsert_customer(seeded, flow) is None
    flow.consent = True
    cust = upsert_customer(seeded, flow, language="hinglish")
    assert cust.id and cust.consent_saved and cust.preferred_language == "hinglish"
    again = upsert_customer(seeded, CaptureFlow(data={"phone": "+919826055555", "city": "Indore"}, consent=True))
    assert again.id == cust.id and again.city == "Indore" and again.name == "Ravi"
    record_visit(seeded, again)
    assert again.total_calls == 1


def test_save_deal_and_last_deals(seeded):
    n, call = _deal(seeded)
    cust = find_by_phone(seeded, "+919826012345")
    rows = save_deal(seeded, call.id, cust.id, n)
    assert len(rows) == 1 and rows[0].unit_price >= rows[0].floor_at_time and rows[0].tier_id
    last = last_deals_for(seeded, cust.id, load_catalog(seeded))
    assert last[(rows[0].product_id, 10)] == rows[0].unit_price


def test_last_deals_skips_unknown_products(seeded):
    cust = find_by_phone(seeded, "9826012345")
    assert last_deals_for(seeded, cust.id, {}) == {}


def test_delete_customer_keeps_anonymised_deals(seeded):
    n, call = _deal(seeded)
    flow = CaptureFlow(data={"name": "Ravi", "phone": "+919826055555"}, consent=True)
    cust = upsert_customer(seeded, flow)
    call.customer_id = cust.id
    save_deal(seeded, call.id, cust.id, n)
    seeded.commit()
    assert delete_customer(seeded, cust.id)
    assert seeded.get(Customer, cust.id) is None
    deals = seeded.scalars(select(DealItem).where(DealItem.call_id == call.id)).all()
    assert deals and all(d.customer_id is None for d in deals)
    text = seeded.get(Call, call.id).transcript[0]["text"]
    assert "98-260-55555" not in text and "Ravi" not in text
    assert delete_customer(seeded, 99999) is False


def test_search_and_csv(seeded):
    assert [c.name for c in search_customers(seeded, "Verma")] == ["Sunita Verma"]
    assert len(search_customers(seeded, "+9198")) >= 2
    csv_text = customers_csv(seeded)
    assert csv_text.splitlines()[0].startswith("id,name,phone") and "Khan Mobile Point" in csv_text
