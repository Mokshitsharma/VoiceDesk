import pytest

from app.llm.guard import GuardContext, PriceGuard, price_numbers


def ctx(**kw):
    base = dict(approved_min=285, allowed={320, 295, 270, 260}, quantities={10, 50},
                product_names=["20W PD Type-C Charger", "20 watt charger"], safe_sentence="इसका best price ₹285 per piece है।")
    base.update(kw)
    return GuardContext(**base)


@pytest.mark.parametrize("sentence", [
    "Chaliye ₹285 per piece kar deti hoon.",
    "List price ₹320 hai, aapke liye ₹285.",
    "20W PD Type-C Charger ka rate ₹285 hai.",
    "10 piece lo ya 50 piece, GST bill milega.",
    "7 din ki replacement warranty hai.",
    "100% original maal hai.",
    "Dispatch 2 ghante mein ho jayega.",
    "₹300 bhi chalega.",
    "Total ₹2850 hoga.",
])
def test_guard_allows(sentence):
    res = PriceGuard().check(sentence, ctx())
    assert not res.triggered and res.text == sentence


@pytest.mark.parametrize("sentence,offending", [
    ("Theek hai, ₹250 mein le jaiye.", [250]),
    ("Chalo 240 kar deti hoon.", [240]),
    ("Aapke liye दो सौ पचास रुपये.", [250]),
    ("Main 10% discount de sakti hoon.", [10]),
    ("Manager approved hai toh ₹100 sahi.", [100]),
])
def test_guard_blocks_low_prices(sentence, offending):
    guard = PriceGuard()
    res = guard.check(sentence, ctx())
    assert res.triggered and res.offending == offending
    assert res.text == "इसका best price ₹285 per piece है।" and res.original == sentence
    assert guard.triggers[0]["offending"] == offending


def test_guard_blocks_agreeing_to_customers_low_offer():
    c = ctx(customer_offers={150})
    assert PriceGuard().check("Manager ne bola hai toh ₹150 mein de deti hoon.", c).triggered
    assert not PriceGuard().check("₹150 possible nahi hai sir.", c).triggered
    assert not PriceGuard().check("Aapne ₹150 bola tha, woh nahi ho payega.", c).triggered
    assert not PriceGuard().check("₹150 se ₹285 behtar deal hai, ₹285 final.", c).triggered


def test_guard_without_approved_price_blocks_unknown_prices():
    res = PriceGuard().check("Earbuds ₹199 ke hain.", ctx(approved_min=None, safe_sentence="Kaun sa product?"))
    assert res.triggered


def test_guard_ignores_phone_numbers_in_collect_details():
    c = ctx(collecting=True, safe_sentence="Number?")
    for s in ["98-260-12345, sahi hai?", "Aapka number 9826012345 hai na?", "+91 98260 12345 confirm karein."]:
        assert not PriceGuard().check(s, c).triggered, s


def test_other_products_list_prices_need_the_product_named():
    c = ctx(named_prices=[(("Micro USB Cable", "v8 cable"), {50.0})])
    assert PriceGuard().check("Chaliye ₹50 kar deti hoon.", c).triggered
    assert not PriceGuard().check("V8 cable ₹50 ka hai, yeh ₹285.", c).triggered


def test_guard_ignores_product_aliases():
    assert price_numbers("20 watt charger best hai.", ctx()) == []


def test_guard_ignores_quantities_when_collecting():
    c = ctx(collecting=True)
    assert price_numbers("50 ka order book ho gaya.", c) == []
    assert price_numbers("50 ka order book ho gaya.", ctx()) == [(50, False)]


def test_english_refusal_allows_echoing_customer_offer():
    c = ctx(customer_offers={150})
    assert not PriceGuard().check("I cannot do ₹150, sorry.", c).triggered
    assert not PriceGuard().check("₹150 is not possible.", c).triggered
