"""Demo call history for the dashboard, produced by the REAL negotiation engine.

Each synthetic buyer asks for a product, makes offers that creep upwards and either takes the engine's
counter, walks away or hangs up. Every price in these calls comes from Negotiator, exactly as in a live
call; only the buyer's lines and the agent's template sentences are canned.
"""
from __future__ import annotations

import random
import uuid
from datetime import timedelta

from sqlalchemy.orm import Session

from .catalog import load_catalog
from .llm.templates import template_reply
from .models import Call, Customer, DealItem, utcnow
from .negotiation.engine import Action, Negotiator, ProductRequest, TurnInput
from .negotiation.pricing import effective_floor, tier_for

OBJECTIONS = ["price_high", "price_high", "price_high", "competitor", "competitor", "quality", "delivery", "credit"]
ASK_LINES = {"hinglish": "bhai {name} {qty} piece ka rate kya hai?", "hi": "{name} के {qty} piece का rate बताइए",
             "en": "What's your rate for {qty} pcs of {name}?"}
OFFER_LINES = {"hinglish": "{offer} mein de do, {qty} piece final", "hi": "{offer} में दे दीजिए, {qty} piece पक्के",
               "en": "Do it for {offer} a piece and I'll take {qty}"}
ACCEPT_LINES = {"hinglish": "theek hai, done. Pack kar do", "hi": "ठीक है, पक्का", "en": "Okay, deal"}
LEAVE_LINES = {"hinglish": "rehne do bhai, bahut mehenga hai", "hi": "रहने दीजिए, बहुत महंगा है", "en": "No thanks, too expensive"}


def _record(decisions: list, turn: int, intent: str, offer, objection, decision, lang: str) -> None:
    decisions.append({"turn": turn, "intent": intent, "offer": offer, "offer_is_total": False, "products": [],
                      "objection": objection, "competitor": objection == "competitor", "extraction_source": "seed",
                      "lang": lang, "guard_triggers": 0, **decision.to_dict(),
                      "latency": {"turn": turn, "first_audio_ms": None}})


def seed_history(db: Session, n: int = 64, days: int = 30, rng_seed: int = 7) -> int:
    rng = random.Random(rng_seed)
    catalog = load_catalog(db)
    customers = list(db.query(Customer).all())
    pids = list(catalog)
    popular = pids[:8]  # cables and chargers move most
    now = utcnow()
    made = 0
    for _ in range(n):
        pid = rng.choice(popular) if rng.random() < 0.55 else rng.choice(pids)
        spec = catalog[pid]
        qty = rng.choice([5, 8, 12, 20, 25, 30, 50, 60, 100])
        lang = rng.choices(["hinglish", "hi", "en"], weights=[6, 3, 2])[0]
        cust = rng.choice(customers) if customers and rng.random() < 0.45 else None
        when = (now - timedelta(days=rng.random() * days)).replace(hour=rng.randint(10, 19), minute=rng.randint(0, 59))
        neg = Negotiator(catalog)
        names, qtys = {pid: spec.name}, {pid: qty}
        transcript, decisions = [], []

        def say(turn: int, decision) -> None:
            text = template_reply(decision, lang, names=names, qtys=qtys)
            transcript.append({"role": "agent", "text": text, "lang": lang, "turn": turn})

        say(0, neg.start())
        turn = 1
        transcript.append({"role": "user", "text": ASK_LINES[lang].format(name=spec.name, qty=qty), "lang": lang, "turn": turn})
        d = neg.handle(TurnInput("question", [ProductRequest(pid, qty)]))
        _record(decisions, turn, "question", None, "none", d, lang)
        say(turn, d)

        ask = neg.items[pid].ask
        floor = effective_floor(spec, qty)
        # Buyer: opens 55-90% of the ask, raises 3-7% a round, will pay up to a private ceiling.
        offer = round(ask * rng.uniform(0.55, 0.9))
        ceiling = rng.uniform(floor * 0.92, ask * 1.02)
        patience = rng.randint(2, 6)
        objection = rng.choice(OBJECTIONS)
        outcome = "abandoned"
        for _round in range(patience):
            turn += 1
            transcript.append({"role": "user", "text": OFFER_LINES[lang].format(offer=offer, qty=qty), "lang": lang, "turn": turn})
            d = neg.handle(TurnInput("haggle", offer_amount=offer, objection_type=objection,
                                     competitor_mentioned=objection == "competitor"))
            _record(decisions, turn, "haggle", offer, objection, d, lang)
            say(turn, d)
            if d.action is Action.ACCEPT:
                outcome = "deal"
                break
            if d.action is Action.WALK_AWAY:
                outcome = "no_deal"
                break
            counter = min(d.approved.values()) if d.approved else ask
            if counter <= ceiling:
                turn += 1
                transcript.append({"role": "user", "text": ACCEPT_LINES[lang], "lang": lang, "turn": turn})
                d = neg.handle(TurnInput("accept"))
                _record(decisions, turn, "accept", None, "none", d, lang)
                say(turn, d)
                outcome = "deal"
                break
            offer = round(min(offer * rng.uniform(1.03, 1.07), ceiling))
        else:
            if rng.random() < 0.5:
                turn += 1
                transcript.append({"role": "user", "text": LEAVE_LINES[lang], "lang": lang, "turn": turn})
                d = neg.handle(TurnInput("bye"))
                _record(decisions, turn, "bye", None, "price_high", d, lang)
                outcome = "no_deal"

        call = Call(id=str(uuid.uuid4()), customer_id=cust.id if cust and outcome == "deal" else None,
                    started_at=when, ended_at=when + timedelta(seconds=40 + 25 * turn), outcome=outcome, source="seed",
                    language_mix={lang: turn}, transcript=transcript, decisions=decisions, latency=[])
        db.add(call)
        if outcome == "deal":
            item = neg.items[pid]
            tier = tier_for(spec, item.qty)
            db.add(DealItem(call_id=call.id, customer_id=call.customer_id, product_id=pid, qty=item.qty,
                            tier_id=tier.id, opening_price=item.opening, unit_price=item.accepted_price,
                            line_total=item.accepted_price * item.qty, floor_at_time=effective_floor(spec, item.qty),
                            created_at=when))
            if cust:
                cust.total_calls += 1
        made += 1
    db.commit()
    return made
