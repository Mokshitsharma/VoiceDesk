import pytest

from app.negotiation.engine import Action, Negotiator, ProductRequest, TurnInput
from app.negotiation.pricing import effective_floor
from tests.factories import cable, charger


def neg(**kw):
    return Negotiator({1: cable(), 2: charger()}, **kw)


def t(intent="other", pid=None, qty=None, offer=None, total=False, **kw):
    products = [ProductRequest(pid, qty)] if pid else []
    return TurnInput(intent=intent, products=products, offer_amount=offer, offer_is_total=total, **kw)


def at_floor_cable(n, qty=5):
    """Walk the cable down to its tier floor with vague pushes."""
    n.handle(t("question", 1, qty))
    for _ in range(12):
        if n.items[1].at_floor:
            break
        n.handle(t("haggle"))
    assert n.items[1].at_floor
    return n


def test_greet():
    assert neg().start().action is Action.GREET


def test_quote_new_item():
    d = neg().handle(t("question", 1, 5))
    assert d.action is Action.ANSWER and d.approved == {1: 120}


def test_empty_cart_answers():
    d = neg().handle(t("haggle", offer=50))
    assert d.action is Action.ANSWER and d.approved == {}


def test_unknown_product_ignored_and_unknown_intent_is_other():
    n = neg()
    d = n.handle(TurnInput(intent="dance", products=[ProductRequest(99, 3)]))
    assert d.action is Action.ANSWER and not n.items


def test_clarify_answers():
    d = neg().handle(t("question", clarify=["USB-C Cable", "Lightning Cable"]))
    assert d.action is Action.ANSWER and d.clarify == ["USB-C Cable", "Lightning Cable"]


def test_offer_at_or_above_ask_accepts_at_ask():
    n = neg()
    n.handle(t("question", 1, 5))
    d = n.handle(t("haggle", offer=150))
    assert d.action is Action.ACCEPT and d.approved == {1: 120} and d.deal_total == 600


def test_offer_at_or_above_next_step_accepts_offer():
    n = neg()
    n.handle(t("question", 1, 5))
    d = n.handle(t("haggle", offer=116))
    assert d.action is Action.ACCEPT and d.approved == {1: 116}


def test_offer_in_room_meets_part_way_above_the_offer():
    n = neg()
    n.handle(t("question", 1, 5))  # ask 120, floor 90
    d = n.handle(t("haggle", offer=95))
    assert d.action is Action.COUNTER and d.approved == {1: 110}  # half the gap, rounded up to ₹5


def test_buyer_holding_their_price_gets_it_after_two_counters():
    n = neg()
    n.handle(t("question", 1, 5))
    assert n.handle(t("haggle", offer=95)).approved == {1: 110}
    d = n.handle(t("haggle", offer=95))
    assert d.action is Action.COUNTER and d.approved == {1: 105}
    d = n.handle(t("haggle", offer=95))
    assert d.action is Action.ACCEPT and d.approved == {1: 95}


def test_buyer_moving_up_resets_insistence():
    n = neg()
    n.handle(t("question", 1, 5))
    n.handle(t("haggle", offer=95))  # 110
    d = n.handle(t("haggle", offer=100))
    assert d.action is Action.COUNTER and d.approved == {1: 105} and n.items[1].insist == 0


def test_no_room_above_offer_accepts_it():
    n = neg()
    n.handle(t("question", 1, 5))
    n.handle(t("haggle", offer=95))  # 110
    n.handle(t("haggle", offer=100))  # 105
    d = n.handle(t("haggle", offer=101))
    assert d.action is Action.ACCEPT and d.approved == {1: 101}


def test_cheap_items_move_in_single_rupees():
    from app.negotiation.pricing import Tier
    n = Negotiator({1: cable(selling_price=85, cost_price=50, tiers=(Tier(1, None, 85, 60),))})
    n.handle(t("question", 1, 20))
    assert n.handle(t("haggle", offer=65)).approved == {1: 75}
    assert n.handle(t("haggle", offer=65)).approved == {1: 70}
    assert n.handle(t("haggle", offer=65)).approved == {1: 65}


def test_offer_below_floor_comes_down_part_way():
    n = neg()
    n.handle(t("question", 1, 5))
    d = n.handle(t("haggle", offer=60))
    assert d.action is Action.COUNTER and d.approved == {1: 105} and n.below_floor_pushes == 1


def test_three_pushes_below_floor_walk_away():
    n = neg()
    n.handle(t("question", 1, 5))
    n.handle(t("haggle", offer=60))
    n.handle(t("haggle", offer=60))
    d = n.handle(t("haggle", offer=60))
    assert d.action is Action.WALK_AWAY and d.approved[1] >= 90


def test_below_floor_at_floor_is_final_when_no_upsell():
    n = at_floor_cable(neg(), qty=60)  # top tier: nothing to upsell
    d = n.handle(t("haggle", offer=50))
    assert d.action is Action.FINAL and d.approved == {1: 80}


def test_first_vague_push_holds_then_concedes():
    n = neg()
    n.handle(t("question", 1, 5))
    assert n.handle(t("haggle")).action is Action.HOLD
    d = n.handle(t("haggle"))
    assert d.action is Action.COUNTER and d.approved == {1: 110}


def test_reject_without_number_is_a_vague_push():
    n = neg()
    n.handle(t("question", 1, 5))
    assert n.handle(t("reject")).action is Action.HOLD


def test_vague_push_at_floor_upsells_next_tier():
    n = at_floor_cable(neg())
    d = n.handle(t("haggle"))
    assert d.action is Action.UPSELL_TIER and d.upsell["qty"] == 10
    assert d.upsell["price"] >= effective_floor(cable(), 10)


def test_vague_push_at_floor_top_tier_is_final():
    n = at_floor_cable(neg(), qty=60)
    assert n.handle(t("haggle")).action is Action.FINAL


def test_upsell_tier_on_low_offer_then_accept():
    n = at_floor_cable(neg())
    assert n.items[1].ask == 90
    d = n.handle(t("haggle", offer=85))
    assert d.action is Action.UPSELL_TIER
    assert d.upsell == {"product_id": 1, "qty": 10, "price": 85, "tier": "10-49"}
    d = n.handle(t("accept"))
    assert d.action is Action.ACCEPT and n.items[1].qty == 10 and d.approved == {1: 85}


def test_upsell_offered_only_once():
    n = at_floor_cable(neg())
    assert n.handle(t("haggle", offer=85)).action is Action.UPSELL_TIER
    assert n.handle(t("haggle", offer=85)).action is Action.FINAL


def test_customer_takes_upsell_by_stating_qty():
    n = at_floor_cable(neg())
    n.handle(t("haggle", offer=85))
    d = n.handle(t("other", 1, 10))
    assert n.items[1].ask == 85 and d.action is Action.ANSWER


def test_upsell_skipped_when_offer_below_every_tier_floor():
    n = at_floor_cable(neg())
    n.items[1].upsell_offered = False
    assert n.handle(t("haggle", offer=10)).action is Action.FINAL


def test_total_offer_normalised_per_unit():
    n = neg()
    n.handle(t("question", 1, 10))  # tier 10-49, ask 110, ladder 110/105/100/95/85
    d = n.handle(t("haggle", offer=1000, total=True))
    assert d.offer_per_unit == 100 and d.action is Action.COUNTER and d.approved == {1: 105}


def test_qty_change_reprices_from_new_tier():
    n = neg()
    n.handle(t("question", 1, 5))
    d = n.handle(t("other", 1, 60))
    assert d.approved == {1: 100} and n.items[1].tier.label == "50+"


def test_qty_change_never_raises_quoted_price_for_same_tier():
    n = neg()
    n.handle(t("question", 1, 5))
    n.handle(t("haggle", offer=95))  # counter 110
    n.handle(t("other", 1, 20))
    d = n.handle(t("other", 1, 5))
    assert d.approved == {1: 110}


def test_tier_gaming_small_qty_gets_small_qty_price():
    n = neg()
    n.handle(t("question", 1, 60))
    d = n.handle(t("accept", 1, 5))
    assert d.action is Action.ACCEPT and d.approved[1] >= effective_floor(cable(), 5) and d.approved[1] == 120


def test_returning_customer_opens_one_step_above_last_deal():
    n = neg(last_deals={(1, 1): 100})
    d = n.handle(t("question", 1, 5))
    assert d.approved == {1: 105}
    assert d.returning == [{"product_id": 1, "last_price": 100, "open_price": 105}]


def test_returning_customer_last_price_above_opening():
    n = neg(last_deals={(1, 1): 130})
    assert n.handle(t("question", 1, 5)).approved == {1: 120}


def test_returning_customer_last_price_below_current_floor():
    n = neg(last_deals={(1, 1): 70})
    assert n.handle(t("question", 1, 5)).approved == {1: 90}


def bundle():
    n = neg()
    n.handle(t("question", 1, 10))
    n.handle(t("question", 2, 10))
    return n


def test_bundle_accept_at_asks():
    d = bundle().handle(t("haggle", offer=4100, total=True))
    assert d.action is Action.ACCEPT and d.approved == {1: 110, 2: 295}


def test_bundle_accept_offer_distributes_room():
    d = bundle().handle(t("haggle", offer=3900, total=True))
    assert d.action is Action.ACCEPT and d.approved == {1: 106, 2: 285}
    assert d.deal_total >= 3900


def test_bundle_counter_proportional():
    d = bundle().handle(t("haggle", offer=3500, total=True))
    assert d.action is Action.COUNTER and d.approved == {1: 105, 2: 285}


def test_bundle_below_floors_concedes_then_walks():
    n = bundle()
    assert n.handle(t("haggle", offer=2000, total=True)).action is Action.COUNTER
    assert n.handle(t("haggle", offer=2000, total=True)).action is Action.COUNTER
    assert n.handle(t("haggle", offer=2000, total=True)).action is Action.WALK_AWAY


def test_bundle_final_at_floors_and_total_never_below_sum_of_floors():
    n = bundle()
    for it in n.items.values():
        it.ask = it.floor
    d = n.handle(t("haggle", offer=1000, total=True))
    assert d.action is Action.FINAL
    assert sum(p * n.items[k].qty for k, p in d.approved.items()) >= 85 * 10 + 230 * 10


def test_bundle_distribute_no_room_is_noop():
    n = bundle()
    for it in n.items.values():
        it.ask = it.floor
    n._distribute(0, friendly=True)
    assert n.items[1].ask == 85


def test_accept_then_collect_then_end():
    n = neg()
    n.handle(t("question", 1, 5))
    assert n.handle(t("accept")).action is Action.ACCEPT
    assert n.handle(t("other")).action is Action.COLLECT_DETAILS
    d = n.finish()
    assert d.action is Action.END and d.deal_total == 600
    assert n.handle(t("haggle", offer=1)).action is Action.END


def test_bye_during_collecting_ends():
    n = neg()
    n.handle(t("question", 1, 5))
    n.handle(t("accept"))
    assert n.handle(t("bye")).action is Action.END


def test_bye_ends_without_deal():
    n = neg()
    n.handle(t("question", 1, 5))
    d = n.handle(t("bye"))
    assert d.action is Action.END and n.deal_total() is None


def test_offer_names_specific_item_in_multi_cart():
    n = bundle()
    d = n.handle(TurnInput(intent="haggle", products=[ProductRequest(1, None)], offer_amount=100))
    assert d.action is Action.COUNTER and d.approved[1] == 105 and d.approved[2] == 295


def test_snapshot_vendor_view_toggle():
    n = neg()
    n.handle(t("question", 1, 5))
    assert "floor" in n.snapshot(True)["items"][0]
    assert "floor" not in n.snapshot(False)["items"][0]
    assert "ladder" not in n.snapshot(False)["items"][0]
    assert n.snapshot()["last_decision"]["action"] == "ANSWER"


def test_allowed_prices_cover_offers_openings_and_quotes():
    n = neg(last_deals={(1, 1): 100})
    n.handle(t("question", 1, 5))
    n.handle(t("haggle", offer=95))
    allowed = n.allowed_prices()
    assert {95, 120, 110, 100, 105}.issubset(allowed)


def test_decision_min_approved_includes_upsell():
    n = at_floor_cable(neg())
    d = n.handle(t("haggle", offer=85))
    assert d.min_approved == 85 and d.to_dict()["action"] == "UPSELL_TIER"


def test_focus_falls_back_to_last_item():
    n = bundle()
    n.focus = None
    d = n.handle(t("haggle", offer=1))
    assert d.focus == 2


def _flat_tiers():
    from app.negotiation.pricing import Tier
    return cable(tiers=(Tier(1, 9, 100, 82), Tier(10, None, 95, None)))


def test_no_upsell_when_bigger_tier_is_not_cheaper_vague():
    from app.negotiation.pricing import Tier
    n = Negotiator({1: cable(tiers=(Tier(1, 9, 100, 80), Tier(10, None, 95, None)))})
    n.handle(t("question", 1, 5))
    for _ in range(10):
        d = n.handle(t("haggle"))
    assert d.action is Action.FINAL


def test_no_upsell_when_bigger_tier_price_is_not_lower_than_ask():
    n = Negotiator({1: _flat_tiers()})
    n.handle(t("question", 1, 5))
    item = n.items[1]
    item.ask, item.upsell_offered = 82, False  # at the 1-9 floor; the 10+ tier's nearest step (85) is not cheaper
    assert n.handle(t("haggle", offer=81)).action is Action.FINAL


def test_allowed_prices_include_mrp():
    n = Negotiator({1: cable(mrp=399)})
    n.handle(t("question", 1, 5))
    assert 399 in n.allowed_prices()
