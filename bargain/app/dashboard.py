"""Vendor dashboard data: orders received and cancelled, and what buyers asked versus what we closed at.

No revenue, profit or P&L: quantities and per-piece prices only.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from .catalog import load_catalog
from .models import Call, Customer, DealItem, utcnow

CANCELLED = ("no_deal", "abandoned")


def _lowest_asks(call: Call) -> dict[int, float]:
    """Lowest per-piece price the buyer asked for, per product, from the engine's decision log."""
    asks: dict[int, float] = {}
    for d in call.decisions or []:
        per_unit, pid = d.get("offer_per_unit"), d.get("focus")
        if per_unit and pid is not None:
            asks[int(pid)] = min(asks.get(int(pid), per_unit), per_unit)
    return asks


def _avg(values: list[float]) -> float | None:
    return round(sum(values) / len(values)) if values else None  # whole rupees read better


def build(db: Session, sources: tuple[str, ...] = ("web", "seed"), days: int = 30) -> dict:
    now = utcnow()
    since = now - timedelta(days=days)
    calls = db.scalars(select(Call).where(Call.source.in_(sources), Call.started_at >= since)
                       .order_by(Call.started_at.desc())).all()
    ids = {c.id for c in calls}
    items_by_call: dict[str, list[DealItem]] = defaultdict(list)
    for i in db.scalars(select(DealItem)):
        if i.call_id in ids:
            items_by_call[i.call_id].append(i)
    catalog = load_catalog(db, active_only=False)
    customers = {c.id: c for c in db.scalars(select(Customer))}

    received = [c for c in calls if c.outcome == "deal"]
    cancelled = [c for c in calls if c.outcome in CANCELLED]
    pieces = sum(i.qty for c in received for i in items_by_call[c.id])

    # Orders per day, oldest first, with empty days kept so the axis is honest.
    by_day: dict[str, Counter] = {}
    for k in range(days - 1, -1, -1):
        by_day[(now - timedelta(days=k)).strftime("%d %b")] = Counter()
    for c in calls:
        key = c.started_at.strftime("%d %b")
        if key in by_day:
            by_day[key]["received" if c.outcome == "deal" else "cancelled"] += 1

    # Asked vs closed, per product.
    per_product: dict[int, dict[str, list[float]]] = defaultdict(lambda: {"ask": [], "close": [], "list": []})
    ask_gap: list[float] = []
    for c in calls:
        asks = _lowest_asks(c)
        for pid, ask in asks.items():
            per_product[pid]["ask"].append(ask)
        for i in items_by_call[c.id]:
            per_product[i.product_id]["close"].append(i.unit_price)
            per_product[i.product_id]["list"].append(i.opening_price)
            if i.product_id in asks and i.unit_price > 0:
                ask_gap.append((i.unit_price - asks[i.product_id]) / i.unit_price)
    products = []
    for pid, v in per_product.items():
        if not v["ask"] or not v["close"] or pid not in catalog:
            continue
        products.append({"name": catalog[pid].name, "ask": _avg(v["ask"]), "close": _avg(v["close"]),
                         "list": _avg(v["list"]), "n": len(v["close"])})
    products.sort(key=lambda p: p["n"], reverse=True)

    # Recent orders, each with its bargain gap: buyer's lowest ask -> our close -> list price.
    recent = []
    for c in calls[:14]:
        items = items_by_call[c.id]
        asks = _lowest_asks(c)
        focus = items[0].product_id if items else (next(iter(asks)) if asks else None)
        spec = catalog.get(focus) if focus is not None else None
        line = next((i for i in items if i.product_id == focus), None)
        qty = line.qty if line else None
        if spec and qty is None:
            qty = next((p.get("qty") for d in c.decisions or [] for p in d.get("products") or [] if p.get("qty")), None)
        opening = line.opening_price if line else (spec.selling_price if spec else None)
        cust = customers.get(c.customer_id) if c.customer_id else None
        recent.append({
            "id": c.id, "when": c.started_at, "outcome": c.outcome,
            "buyer": (cust.shop_name or cust.name) if cust else "New caller",
            "product": spec.name if spec else "No product named", "more": max(0, len(items) - 1),
            "qty": qty, "ask": asks.get(focus) if focus is not None else None,
            "close": line.unit_price if line else None, "list": opening,
            "rounds": sum(1 for d in c.decisions or [] if d.get("intent") == "haggle"),
        })

    top = Counter()
    for c in received:
        for i in items_by_call[c.id]:
            if i.product_id in catalog:
                top[catalog[i.product_id].name] += i.qty

    reasons = Counter()
    for c in cancelled:
        objs = [d.get("objection") for d in c.decisions or [] if d.get("objection") not in (None, "none")]
        reasons[objs[-1] if objs else "no reason given"] += 1

    finished = len(received) + len(cancelled)
    return {
        "days": days,
        "received": len(received),
        "cancelled": len(cancelled),
        "win_rate": round(100 * len(received) / finished, 1) if finished else None,
        "pieces": pieces,
        "ask_gap": round(100 * sum(ask_gap) / len(ask_gap), 1) if ask_gap else None,
        "daily": {"labels": list(by_day), "received": [v["received"] for v in by_day.values()],
                  "cancelled": [v["cancelled"] for v in by_day.values()]},
        "products": products[:8],
        "recent": recent,
        "top": top.most_common(6),
        "cancel_reasons": reasons.most_common(),
    }
