import pytest

from app.negotiation.pricing import (
    ProductSpec, Tier, build_ladder, effective_floor, ladder_for, opening_for, raw_floor,
    round_up_friendly, tier_for, validate_tiers,
)
from tests.factories import cable


@pytest.mark.parametrize("qty,label", [(1, "1-9"), (9, "1-9"), (10, "10-49"), (49, "10-49"), (50, "50+"), (5000, "50+")])
def test_tier_for(qty, label):
    assert tier_for(cable(), qty).label == label


def test_tier_for_rejects_zero():
    with pytest.raises(ValueError):
        tier_for(cable(), 0)


def test_tier_for_without_tiers_uses_selling_price():
    p = ProductSpec(id=9, name="x", selling_price=50, cost_price=30)
    assert tier_for(p, 7).opening_price == 50


def test_tier_for_gap_falls_back_to_lower_tier():
    p = cable(tiers=(Tier(1, 5, 120, 90), Tier(10, None, 100, 80)))
    assert tier_for(p, 7).min_qty == 1


@pytest.mark.parametrize("raw,expected", [(7.2, 8), (19.0, 19), (77.0, 80), (80.0, 80), (80.01, 85), (499.0, 500), (612.0, 620)])
def test_round_up_friendly(raw, expected):
    assert round_up_friendly(raw) == expected


def test_effective_floor_uses_tier_floor_when_above_margin():
    assert effective_floor(cable(), 5) == 90


def test_effective_floor_derives_from_margin_when_tier_floor_missing():
    # cost 70 * 1.10 = 77 -> rounded up to 80
    assert raw_floor(cable(), tier_for(cable(), 60)) == pytest.approx(77)
    assert effective_floor(cable(), 60) == 80


def test_effective_floor_margin_beats_low_tier_floor():
    p = cable(tiers=(Tier(1, None, 120, 50),))
    assert effective_floor(p, 1) == 80


def test_manual_floor_used_when_tier_floor_missing():
    p = cable(manual_floor=95, tiers=(Tier(1, None, 120, None),))
    assert effective_floor(p, 3) == 95


def test_effective_floor_never_below_raw():
    p = cable(cost_price=71.3, min_margin_pct=10, tiers=(Tier(1, None, 120, None),))
    assert effective_floor(p, 1) >= 71.3 * 1.1


def test_opening_lifted_to_floor_on_bad_data():
    p = cable(tiers=(Tier(1, None, 60, None),))
    assert opening_for(p, 1) == effective_floor(p, 1) == 80


@pytest.mark.parametrize("strategy,steps", [("firm", 2), ("balanced", 4), ("flexible", 6)])
def test_ladder_step_counts(strategy, steps):
    ladder = build_ladder(1000, 700, strategy)
    assert ladder[0] == 1000 and ladder[-1] == 700
    assert len(ladder) == steps + 1
    assert all(a > b for a, b in zip(ladder, ladder[1:]))


def test_ladder_balanced_cable_values():
    assert ladder_for(cable(), 1) == [120, 115, 105, 100, 90]
    assert ladder_for(cable(), 60) == [100, 95, 90, 85, 80]


def test_ladder_collapses_when_room_is_tiny():
    ladder = build_ladder(92, 90, "flexible")
    assert ladder[0] == 92 and ladder[-1] == 90
    assert all(a > b for a, b in zip(ladder, ladder[1:]))


def test_ladder_opening_equals_floor():
    assert build_ladder(90, 90, "balanced") == [90]


def test_unknown_strategy_defaults_to_balanced():
    assert len(build_ladder(1000, 600, "weird")) == 5


def test_validate_tiers_ok():
    assert validate_tiers(cable().tiers) == []
    assert validate_tiers([]) == []


@pytest.mark.parametrize("tiers,fragment", [
    ([Tier(2, None, 100)], "start at qty 1"),
    ([Tier(1, 10, 100), Tier(10, None, 90)], "overlap"),
    ([Tier(1, 5, 100), Tier(8, None, 90)], "Gap"),
    ([Tier(1, 9, 100), Tier(10, 20, 90)], "last tier"),
    ([Tier(1, None, 100), Tier(10, None, 90)], "only the last tier"),
    ([Tier(1, 9, 100), Tier(10, None, 110)], "opening price is higher"),
    ([Tier(1, 9, 100, 80), Tier(10, None, 95, 85)], "floor is higher"),
    ([Tier(1, None, 100, 120)], "floor is above"),
    ([Tier(1, None, 0)], "positive"),
    ([Tier(1, 0, 100), Tier(1, None, 90)], "max qty is below"),
    ([Tier(0, None, 100)], "at least 1"),
])
def test_validate_tiers_errors(tiers, fragment):
    assert any(fragment in e for e in validate_tiers(tiers))
