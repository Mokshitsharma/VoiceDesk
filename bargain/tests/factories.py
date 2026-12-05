from app.negotiation.pricing import ProductSpec, Tier


def cable(strategy="balanced", **kw):
    """Tiers 1-9 @120 (floor 90), 10-49 @110 (floor 85), 50+ @100 (derived floor 77 -> 80)."""
    base = dict(id=1, name="USB-C Cable", selling_price=120, cost_price=70, min_margin_pct=10, strategy=strategy,
                tiers=(Tier(1, 9, 120, 90, 11), Tier(10, 49, 110, 85, 12), Tier(50, None, 100, None, 13)),
                aliases=("type c cable",))
    base.update(kw)
    return ProductSpec(**base)


def charger(strategy="balanced", **kw):
    base = dict(id=2, name="20W Charger", selling_price=320, cost_price=195, min_margin_pct=10, strategy=strategy,
                tiers=(Tier(1, 9, 320, 250, 21), Tier(10, 49, 295, 230, 22), Tier(50, None, 270, None, 23)),
                aliases=("pd charger",))
    base.update(kw)
    return ProductSpec(**base)
