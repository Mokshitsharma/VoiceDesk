"""Per-turn negotiation policy over a multi-product cart.

Inputs are structured facts (intent, products, offer) produced by the extraction
step. Outputs are an Action plus approved prices. The reply LLM only verbalises
a Decision; it can never change one.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from enum import Enum

from .pricing import (
    ProductSpec,
    Tier,
    effective_floor,
    friendly_step,
    ladder_for,
    round_up_friendly,
    tier_for,
)

_EPS = 1e-6
WALK_AWAY_PUSHES = 3


class Action(str, Enum):
    GREET = "GREET"
    ANSWER = "ANSWER"
    HOLD = "HOLD"
    COUNTER = "COUNTER"
    FINAL = "FINAL"
    WALK_AWAY = "WALK_AWAY"
    ACCEPT = "ACCEPT"
    UPSELL_TIER = "UPSELL_TIER"
    COLLECT_DETAILS = "COLLECT_DETAILS"
    END = "END"


INTENTS = ("haggle", "accept", "reject", "question", "bye", "other")


@dataclass
class ProductRequest:
    product_id: int
    qty: int | None = None


@dataclass
class TurnInput:
    intent: str = "other"
    products: list[ProductRequest] = field(default_factory=list)
    offer_amount: float | None = None
    offer_is_total: bool = False
    clarify: list[str] = field(default_factory=list)  # candidate names when a spoken name was ambiguous
    competitor_mentioned: bool = False
    objection_type: str | None = None


@dataclass
class CartItem:
    product: ProductSpec
    qty: int
    ask: float
    ladder: list[float]
    floor: float
    opening: float
    tier: Tier
    quoted: dict[int, float] = field(default_factory=dict)  # tier min_qty -> lowest ask said in that tier
    upsell_offered: bool = False
    pending_upsell: tuple[int, float] | None = None  # (qty, unit price)
    returning_price: float | None = None
    accepted_price: float | None = None
    last_offer: float | None = None  # buyer's latest per-piece offer
    insist: int = 0  # times the buyer repeated (or lowered) that offer after we countered
    path: list[float] = field(default_factory=list)  # every ask said for this item, for the UI

    def next_step(self) -> float | None:
        lower = [v for v in self.ladder if v < self.ask - _EPS]
        return max(lower) if lower else None

    @property
    def at_floor(self) -> bool:
        return self.ask <= self.floor + _EPS

    @property
    def room(self) -> float:
        return max(self.ask - self.floor, 0.0)


@dataclass
class Decision:
    action: Action
    approved: dict[int, float] = field(default_factory=dict)
    focus: int | None = None
    reason: str = ""
    offer_per_unit: float | None = None
    upsell: dict | None = None
    returning: list[dict] = field(default_factory=list)
    clarify: list[str] = field(default_factory=list)
    bundle_total: float | None = None
    deal_total: float | None = None

    @property
    def min_approved(self) -> float | None:
        prices = list(self.approved.values())
        if self.upsell:
            prices.append(self.upsell["price"])
        return min(prices) if prices else None

    def to_dict(self) -> dict:
        return {
            "action": self.action.value,
            "approved": {str(k): v for k, v in self.approved.items()},
            "focus": self.focus,
            "reason": self.reason,
            "offer_per_unit": self.offer_per_unit,
            "upsell": self.upsell,
            "returning": self.returning,
            "clarify": self.clarify,
            "bundle_total": self.bundle_total,
            "deal_total": self.deal_total,
        }


def _ceil_rupee(x: float) -> float:
    return float(math.ceil(x - _EPS))


# Profit-first bargaining, the way a counter seller does it: never jump to the buyer's number.
# Each counter keeps this share of the gap between our ask and their offer...
KEEP_SHARE = {"firm": 0.6, "balanced": 0.5, "flexible": 0.4}
# ...and only after the buyer holds the same price through this many counters do we take it.
INSIST_TO_ACCEPT = 2


def price_unit(price: float) -> int:
    """Smallest move a seller says out loud: ₹1 under ₹100, ₹5 under ₹1000, else ₹10."""
    return 1 if price < 100 else 5 if price < 1000 else 10


def _round_up(x: float, unit: int) -> float:
    return float(math.ceil(x / unit - _EPS) * unit)


class Negotiator:
    """Holds one call's cart and negotiation state."""

    def __init__(self, catalog: dict[int, ProductSpec], last_deals: dict[tuple[int, int], float] | None = None):
        self.catalog = catalog
        self.last_deals = last_deals or {}  # (product_id, tier min_qty) -> last unit price
        self.items: dict[int, CartItem] = {}
        self.focus: int | None = None
        self.below_floor_pushes = 0
        self.vague_count = 0
        self.rounds = 0
        self.phase = "negotiating"  # negotiating | collecting | done
        self.said_prices: set[float] = set()
        self.customer_offers: set[float] = set()
        self.last_decision: Decision | None = None

    # ----- cart -----------------------------------------------------------
    def _open_price(self, product: ProductSpec, qty: int, ladder: list[float]) -> tuple[float, float | None]:
        tier = tier_for(product, qty)
        last = self.last_deals.get((product.id, tier.min_qty))
        if last is None:
            return ladder[0], None
        above = [v for v in ladder if v > last + _EPS]
        return (min(above) if above else ladder[0]), last

    def _price_item(self, product: ProductSpec, qty: int, previous: CartItem | None) -> CartItem:
        ladder = ladder_for(product, qty)
        tier = tier_for(product, qty)
        ask, returning = self._open_price(product, qty, ladder)
        quoted = dict(previous.quoted) if previous else {}
        if previous is not None:
            quoted[previous.tier.min_qty] = min(quoted.get(previous.tier.min_qty, previous.ask), previous.ask)
        if tier.min_qty in quoted:
            ask = min(ask, quoted[tier.min_qty])  # never raise a price already quoted for this tier
        item = CartItem(product=product, qty=qty, ask=ask, ladder=ladder, floor=effective_floor(product, qty),
                        opening=ladder[0], tier=tier, quoted=quoted,
                        upsell_offered=previous.upsell_offered if previous else False,
                        returning_price=returning)
        if previous is not None and previous.pending_upsell and qty >= previous.pending_upsell[0]:
            ask = min(item.ask, previous.pending_upsell[1])
            item.ask = max(ask, item.floor)
        self._remember(item)
        return item

    def _remember(self, item: CartItem) -> None:
        item.quoted[item.tier.min_qty] = min(item.quoted.get(item.tier.min_qty, item.ask), item.ask)
        self.said_prices.add(item.ask)
        if not item.path or abs(item.path[-1] - item.ask) > _EPS:
            item.path.append(item.ask)

    def _counter_price(self, item: CartItem, toward: float) -> float | None:
        """Our next ask between the current ask and `toward` (an offer or the floor), keeping our share of
        the gap, rounded up to a price a seller would say. None when there is no room left to move."""
        unit = price_unit(item.ask)
        keep = KEEP_SHARE.get(item.product.strategy, 0.5)
        target = max(toward, item.floor)
        price = _round_up(target + (item.ask - target) * keep, unit)
        price = min(price, item.ask - unit)  # always a real step down
        price = max(price, target, item.floor)
        return price if price < item.ask - _EPS else None

    def set_item(self, product_id: int, qty: int | None) -> tuple[CartItem, bool]:
        """Add or re-quantify an item. Returns (item, is_new)."""
        product = self.catalog[product_id]
        current = self.items.get(product_id)
        if current is None:
            item = self._price_item(product, max(1, qty or 1), None)
            self.items[product_id] = item
            return item, True
        if qty and qty != current.qty:
            self.items[product_id] = self._price_item(product, qty, current)
        return self.items[product_id], False

    # ----- policy ---------------------------------------------------------
    def start(self) -> Decision:
        return self._emit(Decision(Action.GREET, reason="call opened"))

    def reopen(self) -> None:
        """Back from the details step to bargaining (buyer adds an item or haggles again). Asks never go up."""
        if self.phase == "collecting":
            self.phase = "negotiating"
            for it in self.items.values():
                it.accepted_price = None

    def finish(self, reason: str = "details collected") -> Decision:
        self.phase = "done"
        return self._emit(Decision(Action.END, approved=self._accepted(), reason=reason,
                                   deal_total=self.deal_total()))

    def handle(self, turn: TurnInput) -> Decision:
        self.rounds += 1
        intent = turn.intent if turn.intent in INTENTS else "other"
        if self.phase == "done":
            return self._emit(Decision(Action.END, approved=self._accepted(), reason="call already closed"))
        if self.phase == "collecting":
            if intent == "bye":
                return self.finish("customer left during details")
            return self._emit(Decision(Action.COLLECT_DETAILS, approved=self._accepted(),
                                       reason="deal agreed, collecting details", deal_total=self.deal_total()))

        returning: list[dict] = []
        added = False
        for req in turn.products:
            if req.product_id not in self.catalog:
                continue
            item, is_new = self.set_item(req.product_id, req.qty)
            self.focus = req.product_id
            added = added or is_new
            if is_new and item.returning_price is not None:
                returning.append({"product_id": item.product.id, "last_price": item.returning_price,
                                  "open_price": item.ask})

        if turn.clarify:
            return self._emit(Decision(Action.ANSWER, approved=self._asks(), focus=self.focus,
                                       reason="product name ambiguous", clarify=list(turn.clarify),
                                       returning=returning))
        if intent == "bye":
            self.phase = "done"
            return self._emit(Decision(Action.END, approved=self._asks(), reason="customer ended the call"))
        if not self.items:
            return self._emit(Decision(Action.ANSWER, reason="no product in cart yet"))

        if turn.offer_amount is not None and turn.offer_amount > 0:
            self.customer_offers.add(float(turn.offer_amount))
            if turn.offer_is_total and len(self.items) > 1 and len(turn.products) != 1:
                decision = self._bundle_offer(float(turn.offer_amount))
            else:
                decision = self._single_offer(turn, float(turn.offer_amount))
        elif intent == "accept":
            decision = self._accept_current()
        elif intent in ("haggle", "reject"):
            decision = self._vague_push()
        else:
            decision = Decision(Action.ANSWER, approved=self._asks(), focus=self.focus,
                                reason="new item quoted" if added else "question answered")
        decision.returning = returning or decision.returning
        return self._emit(decision)

    def _focus_item(self) -> CartItem:
        if self.focus in self.items:
            return self.items[self.focus]
        return next(reversed(self.items.values()))

    def _single_offer(self, turn: TurnInput, amount: float) -> Decision:
        item = self._focus_item()
        if len(turn.products) == 1 and turn.products[0].product_id in self.items:
            item = self.items[turn.products[0].product_id]
        per_unit = amount / item.qty if turn.offer_is_total else amount
        self.customer_offers.add(round(per_unit, 2))
        pid = item.product.id

        if per_unit >= item.ask - _EPS:
            return self._accept_current(reason="offer meets the current ask", per_unit=per_unit)

        # Did they hold the same price after our last counter? A lower offer is a new lowball, not insistence.
        if item.last_offer is not None and abs(per_unit - item.last_offer) <= 0.5:
            item.insist += 1
        else:
            item.insist = 0
        item.last_offer = per_unit

        if per_unit >= item.floor - _EPS:
            close_enough = item.ask - per_unit <= price_unit(item.ask) + _EPS
            if close_enough or item.insist >= INSIST_TO_ACCEPT:
                item.ask = max(_ceil_rupee(per_unit), item.floor)
                self._remember(item)
                return self._accept_current(
                    reason="buyer held their price, we give in" if item.insist >= INSIST_TO_ACCEPT
                    else "offer is one step from our ask", per_unit=per_unit)
            price = self._counter_price(item, per_unit)
            if price is None or price <= per_unit + _EPS:
                item.ask = max(_ceil_rupee(per_unit), item.floor)
                self._remember(item)
                return self._accept_current(reason="no room left above their offer", per_unit=per_unit)
            item.ask = price
            self._remember(item)
            return Decision(Action.COUNTER, approved=self._asks(), focus=pid, offer_per_unit=per_unit,
                            reason="meet them part way, above their offer")

        self.below_floor_pushes += 1
        if self.below_floor_pushes >= WALK_AWAY_PUSHES:
            return Decision(Action.WALK_AWAY, approved=self._asks(), focus=pid, offer_per_unit=per_unit,
                            reason=f"{self.below_floor_pushes} offers below floor")
        price = self._counter_price(item, item.floor)
        if price is not None:
            item.ask = price
            self._remember(item)
            return Decision(Action.COUNTER, approved=self._asks(), focus=pid, offer_per_unit=per_unit,
                            reason="offer below floor, come down part way")
        upsell = self._upsell(item, per_unit)
        if upsell:
            return Decision(Action.UPSELL_TIER, approved=self._asks(), focus=pid, offer_per_unit=per_unit,
                            upsell=upsell, reason="offer fits a bigger bulk tier")
        return Decision(Action.FINAL, approved=self._asks(), focus=pid, offer_per_unit=per_unit,
                        reason="already at floor")

    def _upsell(self, item: CartItem, per_unit: float | None) -> dict | None:
        if item.upsell_offered:
            return None
        for tier in item.product.all_tiers():
            if tier.min_qty <= item.qty:
                continue
            floor_t = effective_floor(item.product, tier.min_qty)
            ladder_t = ladder_for(item.product, tier.min_qty)
            if per_unit is None:
                # No number given: offer the highest step of the bigger tier that beats today's ask.
                better = [v for v in ladder_t if v < item.ask - _EPS]
                if not better:
                    continue
                price = max(better)
            elif floor_t <= per_unit + _EPS:
                above = [v for v in ladder_t if v >= per_unit - _EPS]
                price = min(above) if above else ladder_t[0]
            else:
                continue
            if price >= item.ask - _EPS:
                continue  # not a better deal than the current tier; no point upselling
            item.upsell_offered = True
            item.pending_upsell = (tier.min_qty, price)
            self.said_prices.add(price)
            return {"product_id": item.product.id, "qty": tier.min_qty, "price": price, "tier": tier.label}
        return None

    def _vague_push(self) -> Decision:
        self.vague_count += 1
        item = self._focus_item()
        pid = item.product.id
        if self.vague_count == 1:
            return Decision(Action.HOLD, approved=self._asks(), focus=pid, reason="first vague push, hold and sell value")
        # "थोड़ा और कम" with no number: a small move, a third of the way to the floor.
        unit = price_unit(item.ask)
        if item.ask > item.floor + _EPS:
            step = max(friendly_step(item.ask), (item.ask - item.floor) / 3)
            price = _round_up(item.ask - step, unit)
            price = max(min(price, item.ask - unit), item.floor)
            item.ask = price
            self._remember(item)
            return Decision(Action.COUNTER, approved=self._asks(), focus=pid, reason="vague push, small concession")
        upsell = self._upsell(item, None)
        if upsell:
            return Decision(Action.UPSELL_TIER, approved=self._asks(), focus=pid, upsell=upsell,
                            reason="at floor, offer the next bulk tier")
        return Decision(Action.FINAL, approved=self._asks(), focus=pid, reason="vague push at floor")

    def _accept_current(self, reason: str = "customer accepted", per_unit: float | None = None) -> Decision:
        item = self._focus_item()
        if item.pending_upsell and per_unit is None:
            qty, price = item.pending_upsell
            if item.qty < qty:
                self.items[item.product.id] = item = self._price_item(item.product, qty, item)
            item.ask = max(min(item.ask, price), item.floor)
            item.pending_upsell = None
            self._remember(item)
            reason = "customer took the bulk-tier upsell"
        for it in self.items.values():
            it.accepted_price = it.ask
        self.phase = "collecting"
        return Decision(Action.ACCEPT, approved=self._accepted(), focus=item.product.id, offer_per_unit=per_unit,
                        reason=reason, deal_total=self.deal_total())

    def _bundle_offer(self, total: float) -> Decision:
        items = list(self.items.values())
        ask_total = sum(i.ask * i.qty for i in items)
        floor_total = sum(i.floor * i.qty for i in items)
        next_total = sum((i.next_step() or i.ask) * i.qty for i in items)
        if total >= ask_total - _EPS:
            d = self._accept_current(reason="bundle offer meets the asks")
            d.bundle_total = total
            return d
        if total >= next_total - _EPS and next_total < ask_total - _EPS:
            self._distribute(total, friendly=False)
            d = self._accept_current(reason="bundle offer at or above the next step")
            d.bundle_total = total
            return d
        if total >= floor_total - _EPS and next_total < ask_total - _EPS:
            self._distribute(next_total, friendly=True)
            return Decision(Action.COUNTER, approved=self._asks(), bundle_total=self.cart_total(),
                            reason="bundle counter, conceded in proportion to each item's room")
        self.below_floor_pushes += 1
        if self.below_floor_pushes >= WALK_AWAY_PUSHES:
            return Decision(Action.WALK_AWAY, approved=self._asks(), bundle_total=self.cart_total(),
                            reason=f"{self.below_floor_pushes} offers below floor")
        if any(not i.at_floor for i in items):
            self._distribute(next_total, friendly=True)
            return Decision(Action.COUNTER, approved=self._asks(), bundle_total=self.cart_total(),
                            reason="bundle below floors, concede one step")
        return Decision(Action.FINAL, approved=self._asks(), bundle_total=self.cart_total(),
                        reason="bundle already at the sum of floors")

    def _distribute(self, target_total: float, friendly: bool) -> None:
        """Move every ask down by the same fraction of its own room so the cart totals ~target."""
        items = list(self.items.values())
        ask_total = sum(i.ask * i.qty for i in items)
        room_total = sum(i.room * i.qty for i in items)
        if room_total <= _EPS:
            return
        frac = min(max((ask_total - target_total) / room_total, 0.0), 1.0)
        for i in items:
            raw = i.ask - i.room * frac
            price = round_up_friendly(raw) if friendly else _ceil_rupee(raw)
            i.ask = min(max(price, i.floor), i.ask)
            self._remember(i)

    # ----- views ----------------------------------------------------------
    def _asks(self) -> dict[int, float]:
        return {pid: it.ask for pid, it in self.items.items()}

    def _accepted(self) -> dict[int, float]:
        return {pid: (it.accepted_price if it.accepted_price is not None else it.ask) for pid, it in self.items.items()}

    def cart_total(self) -> float:
        return sum(i.ask * i.qty for i in self.items.values())

    def deal_total(self) -> float | None:
        if any(i.accepted_price is None for i in self.items.values()) or not self.items:
            return None
        return sum(i.accepted_price * i.qty for i in self.items.values())  # type: ignore[operator]

    def allowed_prices(self, include_offers: bool = True) -> set[float]:
        """Numbers the reply may say even if below the approved price (customer's own offers, list prices, past quotes)."""
        allowed = set(self.said_prices) | (set(self.customer_offers) if include_offers else set())
        for it in self.items.values():
            allowed.update(t.opening_price for t in it.product.all_tiers())
            allowed.add(it.product.selling_price)
            if it.product.mrp:
                allowed.add(it.product.mrp)
            if it.returning_price is not None:
                allowed.add(it.returning_price)
        return allowed

    def _emit(self, decision: Decision) -> Decision:
        for price in decision.approved.values():
            self.said_prices.add(price)
        self.last_decision = decision
        return decision

    def snapshot(self, vendor_view: bool = True) -> dict:
        items = []
        for it in self.items.values():
            row = {
                "product_id": it.product.id,
                "name": it.product.name,
                "qty": it.qty,
                "tier": it.tier.label,
                "opening": it.opening,
                "ask": it.ask,
                "accepted_price": it.accepted_price,
                "line_total": it.ask * it.qty,
                "tiers": [{"label": t.label, "opening": t.opening_price} for t in it.product.all_tiers()],
                "returning_price": it.returning_price,
            }
            if vendor_view:
                row["floor"] = it.floor
                row["ladder"] = sorted({*it.path, it.ask, it.floor}, reverse=True)
            items.append(row)
        return {
            "phase": self.phase,
            "rounds": self.rounds,
            "below_floor_pushes": self.below_floor_pushes,
            "items": items,
            "cart_total": self.cart_total(),
            "deal_total": self.deal_total(),
            "last_decision": self.last_decision.to_dict() if self.last_decision else None,
        }
