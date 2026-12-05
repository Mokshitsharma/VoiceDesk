from sqlalchemy import func, select

from app.catalog import load_catalog
from app.models import Customer, DealItem, PriceTier, Product, Vendor
from app.negotiation.pricing import effective_floor, validate_tiers
from app.seed import seed


def test_seed_counts(seeded):
    db = seeded
    assert db.scalar(select(func.count()).select_from(Vendor)) == 1
    assert db.scalar(select(func.count()).select_from(Product)) == 20
    assert db.scalar(select(func.count()).select_from(PriceTier)) == 60
    assert db.scalar(select(func.count()).select_from(Customer)) == 5
    assert db.scalar(select(func.count()).select_from(DealItem)) > 0
    vendor = db.scalars(select(Vendor)).one()
    assert vendor.city == "Indore" and vendor.agent_name == "Riya"


def test_seed_is_idempotent(seeded):
    assert seed(seeded) is False
    assert seed(seeded, reset=True, demo_calls=False) is True
    assert seeded.scalar(select(func.count()).select_from(Product)) == 20


def test_seed_tiers_valid_and_cover_1_9_10_49_50_plus(seeded):
    for spec in load_catalog(seeded).values():
        assert validate_tiers(spec.tiers) == []
        assert [t.label for t in spec.all_tiers()] == ["1-9", "10-49", "50+"]


def test_seed_deals_never_below_floor(seeded):
    catalog = load_catalog(seeded)
    for item in seeded.scalars(select(DealItem)):
        assert item.unit_price >= effective_floor(catalog[item.product_id], item.qty)
        assert item.unit_price >= item.floor_at_time


def test_customer_phones_normalised(seeded):
    for c in seeded.scalars(select(Customer)):
        assert c.phone.startswith("+91") and len(c.phone) == 13


def test_seed_history_is_engine_priced_and_mixed(seeded):
    from app.models import Call
    from app.negotiation.pricing import effective_floor
    from app.seed_history import seed_history
    assert seed_history(seeded, n=40) == 40
    calls = seeded.scalars(select(Call).where(Call.source == "seed", Call.transcript != [])).all()
    assert {c.outcome for c in calls} >= {"deal", "no_deal"}
    catalog = load_catalog(seeded)
    for item in seeded.scalars(select(DealItem)):
        assert item.unit_price >= effective_floor(catalog[item.product_id], item.qty) - 0.01
    offers = [d["offer"] for c in calls for d in c.decisions if d["offer"]]
    assert offers and all(c.transcript for c in calls)
