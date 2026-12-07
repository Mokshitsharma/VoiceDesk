"""Negotiation analytics. Deliberately no revenue/profit/P&L: only how well the agent negotiates."""
from __future__ import annotations

from collections import Counter

from sqlalchemy import select
from sqlalchemy.orm import Session

from .catalog import load_catalog
from .models import Call, DealItem

_EPS = 0.51


def percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    k = (len(ordered) - 1) * pct / 100
    lo, hi = int(k), min(int(k) + 1, len(ordered) - 1)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo), 1)


def _rounds_to_close(call: Call) -> int | None:
    for d in call.decisions or []:
        if d.get("action") == "ACCEPT":
            return d.get("turn")
    return None


def compute(db: Session, sources: tuple[str, ...] = ("web", "seed")) -> dict:
    calls = db.scalars(select(Call).where(Call.source.in_(sources)).order_by(Call.started_at)).all()
    call_ids = {c.id for c in calls}
    items = [i for i in db.scalars(select(DealItem)) if i.call_id in call_ids]
    catalog = load_catalog(db, active_only=False)

    outcomes = Counter(c.outcome for c in calls)
    finished = sum(outcomes.values())
    discount_share, at_floor = [], 0
    tiers: Counter = Counter()
    for i in items:
        room = i.opening_price - i.floor_at_time
        if room > _EPS:
            discount_share.append(max(0.0, min(1.0, (i.opening_price - i.unit_price) / room)))
        if i.unit_price <= i.floor_at_time + _EPS:
            at_floor += 1
        spec = catalog.get(i.product_id)
        label = next((t.label for t in spec.all_tiers() if t.contains(i.qty)), "?") if spec else "?"
        tiers[label] += 1

    upsell_offered = upsell_won = 0
    rounds, objections, langs = [], Counter(), Counter()
    first_audio: list[float] = []
    guard_total = 0
    seen_customers: set[int] = set()
    returning = new = 0
    deal_qty = {(i.call_id, i.product_id): i.qty for i in items}
    for c in calls:
        guard_total += c.guard_triggers or 0
        for lang, n in (c.language_mix or {}).items():
            langs[lang] += n
        if c.customer_id and c.customer_id in seen_customers:
            returning += 1
        else:
            new += 1
        if c.customer_id:
            seen_customers.add(c.customer_id)
        ups = [d["upsell"] for d in c.decisions or [] if d.get("action") == "UPSELL_TIER" and d.get("upsell")]
        if ups:
            upsell_offered += 1
            if any(deal_qty.get((c.id, u["product_id"]), 0) >= u["qty"] for u in ups):
                upsell_won += 1
        if c.outcome == "deal":
            r = _rounds_to_close(c)
            if r:
                rounds.append(r)
        for d in c.decisions or []:
            if d.get("objection") and d["objection"] != "none":
                objections[d["objection"]] += 1
        for lat in c.latency or []:
            if lat.get("turn") and lat.get("first_audio_ms") is not None:
                first_audio.append(lat["first_audio_ms"])

    def pct(n: int, d: int) -> float | None:
        return round(100 * n / d, 1) if d else None

    ratings = [c.rating for c in calls if c.rating]
    solved_answers = [c.solved for c in calls if c.solved is not None]
    solved_yes = sum(1 for v in solved_answers if v)

    tier_order = sorted(tiers, key=lambda label: int(label.split("-")[0].rstrip("+")) if label[0].isdigit() else 9999)
    return {
        "calls": len(calls),
        "outcomes": {k: outcomes.get(k, 0) for k in ("deal", "no_deal", "abandoned")},
        "win_rate": pct(outcomes.get("deal", 0), finished),
        "avg_discount_of_room": round(100 * sum(discount_share) / len(discount_share), 1) if discount_share else None,
        "deals_at_floor": pct(at_floor, len(items)),
        "deal_items": len(items),
        "tier_mix": {label: tiers[label] for label in tier_order},
        "upsell_offered": upsell_offered,
        "upsell_success": pct(upsell_won, upsell_offered),
        "avg_rounds_to_close": round(sum(rounds) / len(rounds), 1) if rounds else None,
        "guard_triggers": guard_total,
        "objections": dict(objections.most_common()),
        "languages": dict(langs.most_common()),
        "returning": returning,
        "new": new,
        "first_audio_p50": percentile(first_audio, 50),
        "first_audio_p90": percentile(first_audio, 90),
        "latency_samples": len(first_audio),
        "rated": len(ratings),
        "rated_share": pct(len(ratings), len(calls)),
        "avg_rating": round(sum(ratings) / len(ratings), 2) if ratings else None,
        "rating_dist": {str(n): ratings.count(n) for n in range(1, 6)},
        "solved": solved_yes,
        "unsolved": len(solved_answers) - solved_yes,
        "solved_rate": pct(solved_yes, len(solved_answers)),
    }
