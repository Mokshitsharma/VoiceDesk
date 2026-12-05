"""Demo data: one Indore wholesale electronics vendor, 20 products with 3 bulk tiers, 5 customers.

Run:  python -m app.seed [--reset]
"""
from __future__ import annotations

import argparse
import uuid
from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .catalog import to_spec
from .config import settings
from .db import get_session, init_engine
from .models import Call, Customer, DealItem, PriceTier, Product, Vendor, utcnow
from .negotiation.pricing import effective_floor, ladder_for, tier_for, validate_tiers, Tier

# name, aliases, category, mrp, tier-1 opening, cost, min margin %, strategy
PRODUCTS = [
    ("USB-C to USB-C Cable 1m 60W", "type c cable, c to c cable, type-c to type-c, c c cable", "Cables", 399, 120, 70, 10, "balanced"),
    ("USB-A to Type-C Cable 1m", "a to c cable, type c charging cable, normal type c cable, usb type c", "Cables", 249, 75, 42, 10, "flexible"),
    ("Lightning Cable 1m", "iphone cable, lightning cable, apple cable", "Cables", 499, 140, 82, 10, "balanced"),
    ("Micro USB Cable 1m", "micro usb, v8 cable, micro cable", "Cables", 199, 50, 27, 12, "flexible"),
    ("20W PD Type-C Charger", "20 watt charger, pd charger, iphone adapter, 20w adapter", "Chargers", 999, 320, 195, 10, "balanced"),
    ("33W Dual Port Fast Charger", "33 watt charger, dual port charger, fast charger", "Chargers", 1299, 420, 255, 10, "balanced"),
    ("65W GaN Charger", "65 watt charger, gan charger, laptop charger", "Chargers", 2499, 950, 610, 8, "firm"),
    ("Dual USB Car Charger 12W", "car charger, gaadi charger, car adapter", "Chargers", 599, 160, 92, 10, "flexible"),
    ("TWS Earbuds Basic BT 5.3", "earbuds, tws, buds, wireless earbuds, airdopes", "Audio", 1999, 480, 300, 10, "balanced"),
    ("TWS Earbuds ANC", "anc buds, noise cancelling earbuds, premium buds, anc earbuds", "Audio", 3999, 1150, 760, 8, "firm"),
    ("Bluetooth Neckband 30h", "neckband, bluetooth neckband, gale wala headphone", "Audio", 1499, 380, 230, 10, "balanced"),
    ("Wired Earphones 3.5mm", "earphone, handsfree, wired earphones, hands free", "Audio", 399, 85, 46, 12, "flexible"),
    ("Power Bank 10000mAh", "10000 power bank, 10k power bank, chhota power bank", "Power Banks", 1499, 560, 360, 10, "balanced"),
    ("Power Bank 20000mAh 22.5W", "20000 power bank, 20k power bank, bada power bank", "Power Banks", 2499, 950, 640, 8, "firm"),
    ("Silicone Phone Cover", "back cover, mobile cover, silicone cover, phone cover", "Accessories", 299, 60, 32, 12, "flexible"),
    ("Tempered Glass 9H", "screen guard, tempered glass, glass guard", "Accessories", 199, 35, 16, 15, "flexible"),
    ("Foldable Mobile Stand", "mobile stand, phone stand, stand", "Accessories", 299, 90, 50, 12, "balanced"),
    ("Type-C OTG Adapter", "otg, otg adapter, c to usb adapter", "Accessories", 199, 45, 22, 12, "flexible"),
    ("32GB Memory Card Class 10", "memory card, sd card, 32gb card, micro sd", "Storage", 699, 290, 205, 8, "firm"),
    ("Bluetooth Speaker 5W", "speaker, bluetooth speaker, chhota speaker", "Audio", 1299, 520, 340, 10, "balanced"),
]

CUSTOMERS = [
    # name, phone, shop, city/area, language, [(days ago, [(product index, qty)])]
    ("Imran Khan", "+919826012345", "Khan Mobile Point", "Rajwada, Indore", "hinglish", [(20, [(0, 50), (4, 20)]), (6, [(8, 10)])]),
    ("Sunita Verma", "+919425012345", "Verma Electronics", "Vijay Nagar, Indore", "hi", [(12, [(12, 10)])]),
    ("Rahul Jain", "+919893012345", "Jain Telecom", "Dewas", "hinglish", [(30, [(14, 100), (15, 100)]), (3, [(1, 60)])]),
    ("Priya Nair", "+917000012345", "Gadget Corner", "Palasia, Indore", "en", [(9, [(6, 5)])]),
    ("Harpreet Singh", "+918889012345", "Singh Mobile Accessories", "Ujjain", "hinglish", [(15, [(10, 25), (11, 30)])]),
]


def _r5(x: float) -> float:
    return float(round(x / 5) * 5) if x >= 20 else float(round(x))


def tiers_for(selling: float, cost: float) -> list[Tier]:
    """1-9 / 10-49 / 50+. The 50+ tier has no explicit floor: it falls back to cost + min margin."""
    return [
        Tier(1, 9, float(selling), _r5(cost * 1.28)),
        Tier(10, 49, _r5(selling * 0.92), _r5(cost * 1.18)),
        Tier(50, None, _r5(selling * 0.85), None),
    ]


def seed(db: Session, reset: bool = False, demo_calls: bool = True) -> bool:
    """Insert demo data. Returns False when data already exists and reset is False."""
    if db.scalars(select(Vendor)).first() and not reset:
        return False
    if reset:
        for model in (DealItem, Call, Customer, PriceTier, Product, Vendor):
            db.execute(delete(model))
        db.commit()

    db.add(Vendor(
        name="Rakesh Agrawal",
        store_name="Malwa Mobile Accessories (Wholesale)",
        city="Indore",
        agent_name="Riya",
        perks="Same-day dispatch inside Indore; 7-day replacement on manufacturing defects; GST bill on every order.",
        languages="en,hi,hinglish",
    ))

    products: list[Product] = []
    for name, aliases, category, mrp, selling, cost, margin, strategy in PRODUCTS:
        tiers = tiers_for(selling, cost)
        problems = validate_tiers(tiers)
        if problems:
            raise ValueError(f"{name}: {problems}")
        p = Product(name=name, aliases=aliases, category=category, unit="pc", mrp=mrp,
                    selling_price=selling, cost_price=cost, min_margin_pct=margin,
                    manual_floor=None, strategy=strategy, active=True)
        p.tiers = [PriceTier(min_qty=t.min_qty, max_qty=t.max_qty, opening_price=t.opening_price,
                             floor_price=t.floor_price) for t in tiers]
        db.add(p)
        products.append(p)
    db.flush()

    now = utcnow()
    for name, phone, shop, city, lang, history in CUSTOMERS:
        cust = Customer(name=name, phone=phone, shop_name=shop, city=city, preferred_language=lang,
                        consent_saved=True, total_calls=len(history),
                        first_seen=now - timedelta(days=max(d for d, _ in history)),
                        last_seen=now - timedelta(days=min(d for d, _ in history)))
        db.add(cust)
        db.flush()
        for days_ago, items in history:
            when = now - timedelta(days=days_ago)
            call = Call(id=str(uuid.uuid4()), customer_id=cust.id, started_at=when,
                        ended_at=when + timedelta(minutes=3), outcome="deal", source="seed",
                        language_mix={lang: 1}, transcript=[], decisions=[], latency=[])
            db.add(call)
            for idx, qty in items:
                prod = products[idx]
                spec = to_spec(prod)
                ladder = ladder_for(spec, qty)
                unit = ladder[len(ladder) // 2]  # a realistic mid-ladder close
                tier = tier_for(spec, qty)
                db.add(DealItem(call_id=call.id, customer_id=cust.id, product_id=prod.id, qty=qty,
                                tier_id=tier.id, opening_price=ladder[0], unit_price=unit,
                                line_total=unit * qty, floor_at_time=effective_floor(spec, qty),
                                created_at=when))
    db.commit()
    from .seed_history import seed_history  # engine-generated demo calls for the dashboard
    if demo_calls:
        seed_history(db)
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed the VoiceDesk Bargain demo database.")
    parser.add_argument("--reset", action="store_true", help="wipe all rows first")
    args = parser.parse_args()
    init_engine(settings.database_url)
    with get_session() as db:
        done = seed(db, reset=args.reset)
    print("seeded" if done else "data already present (use --reset to wipe)")


if __name__ == "__main__":
    main()
