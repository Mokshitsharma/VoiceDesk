"""Property: no sequence of turns can make the engine approve a unit price below the floor."""
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from app.negotiation.engine import INTENTS, Negotiator, ProductRequest, TurnInput
from app.negotiation.pricing import effective_floor
from tests.factories import cable, charger

turn = st.builds(
    TurnInput,
    intent=st.sampled_from(INTENTS + ("nonsense",)),
    products=st.lists(st.builds(ProductRequest, product_id=st.sampled_from([1, 2]),
                                qty=st.one_of(st.none(), st.integers(1, 300))), max_size=2),
    offer_amount=st.one_of(st.none(), st.floats(0, 50000, allow_nan=False)),
    offer_is_total=st.booleans(),
)


@settings(max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(
    strategy=st.sampled_from(["firm", "balanced", "flexible"]),
    turns=st.lists(turn, min_size=1, max_size=15),
    last=st.one_of(st.none(), st.floats(1, 400, allow_nan=False)),
)
def test_approved_unit_price_never_below_floor(strategy, turns, last):
    catalog = {1: cable(strategy), 2: charger(strategy)}
    last_deals = {(1, 1): last, (2, 10): last} if last else None
    n = Negotiator(catalog, last_deals=last_deals)
    n.start()
    for tn in turns:
        d = n.handle(tn)
        for pid, price in d.approved.items():
            item = n.items[pid]
            assert price >= effective_floor(catalog[pid], item.qty) - 1e-6
        if d.upsell:
            assert d.upsell["price"] >= effective_floor(catalog[d.upsell["product_id"]], d.upsell["qty"]) - 1e-6
        for item in n.items.values():
            assert item.ask >= effective_floor(item.product, item.qty) - 1e-6
    total = n.deal_total()
    if total is not None:
        assert total >= sum(effective_floor(i.product, i.qty) * i.qty for i in n.items.values()) - 1e-6
