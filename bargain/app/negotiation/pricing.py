"""Pure pricing maths: bulk tiers, floors and concession ladders.

Nothing here talks to a database or an LLM. Every price the agent may say comes
from these functions (via engine.py), never from model output.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

STRATEGY_STEPS = {"firm": 2, "balanced": 4, "flexible": 6}
_EPS = 1e-9


@dataclass(frozen=True)
class Tier:
    min_qty: int
    max_qty: int | None
    opening_price: float
    floor_price: float | None = None
    id: int | None = None

    def contains(self, qty: int) -> bool:
        return qty >= self.min_qty and (self.max_qty is None or qty <= self.max_qty)

    @property
    def label(self) -> str:
        return f"{self.min_qty}+" if self.max_qty is None else f"{self.min_qty}-{self.max_qty}"


@dataclass(frozen=True)
class ProductSpec:
    id: int
    name: str
    selling_price: float
    cost_price: float
    min_margin_pct: float = 10.0
    manual_floor: float | None = None
    strategy: str = "balanced"
    tiers: tuple[Tier, ...] = field(default_factory=tuple)
    aliases: tuple[str, ...] = field(default_factory=tuple)
    unit: str = "pc"
    mrp: float | None = None
    category: str = ""

    def all_tiers(self) -> tuple[Tier, ...]:
        """Tiers sorted by min_qty; a product without tiers gets one open tier at its selling price."""
        if not self.tiers:
            return (Tier(1, None, self.selling_price, None),)
        return tuple(sorted(self.tiers, key=lambda t: t.min_qty))


def friendly_step(price: float) -> int:
    """Rounding granularity a wholesaler would actually say out loud."""
    if price < 20:
        return 1
    if price < 500:
        return 5
    return 10


def round_up_friendly(price: float) -> float:
    step = friendly_step(price)
    return float(math.ceil(price / step - _EPS) * step)


def tier_for(product: ProductSpec, qty: int) -> Tier:
    if qty < 1:
        raise ValueError("qty must be >= 1")
    tiers = product.all_tiers()
    for tier in tiers:
        if tier.contains(qty):
            return tier
    # Gaps are rejected by validate_tiers(); fall back to the highest tier that starts below qty.
    below = [t for t in tiers if t.min_qty <= qty]
    return below[-1] if below else tiers[0]


def margin_floor(product: ProductSpec) -> float:
    return product.cost_price * (1 + product.min_margin_pct / 100.0)


def raw_floor(product: ProductSpec, tier: Tier) -> float:
    """max(tier floor, else manual floor, cost * (1 + min margin))."""
    explicit = tier.floor_price if tier.floor_price is not None else product.manual_floor
    return max(explicit or 0.0, margin_floor(product))


def effective_floor(product: ProductSpec, qty: int) -> float:
    """Lowest per-unit price the agent may ever approve for this qty, rounded UP to a friendly number."""
    return round_up_friendly(raw_floor(product, tier_for(product, qty)))


def opening_for(product: ProductSpec, qty: int) -> float:
    """Tier opening price, lifted to the floor if the data puts the floor above it."""
    return max(float(tier_for(product, qty).opening_price), effective_floor(product, qty))


def build_ladder(opening: float, floor: float, strategy: str) -> list[float]:
    """Asks from opening down to floor: `steps` concessions, friendly-rounded, strictly decreasing."""
    steps = STRATEGY_STEPS.get(strategy, STRATEGY_STEPS["balanced"])
    opening = max(opening, floor)
    ladder = [float(opening)]
    for i in range(1, steps):
        target = opening - (opening - floor) * i / steps
        value = min(round_up_friendly(target), opening)
        value = max(value, floor)
        if value < ladder[-1] - _EPS and value > floor + _EPS:
            ladder.append(value)
    if floor < ladder[-1] - _EPS:
        ladder.append(float(floor))
    return ladder


def ladder_for(product: ProductSpec, qty: int) -> list[float]:
    return build_ladder(opening_for(product, qty), effective_floor(product, qty), product.strategy)


def validate_tiers(tiers: list[Tier] | tuple[Tier, ...]) -> list[str]:
    """Return human-readable problems; an empty list means the tiers are valid."""
    errors: list[str] = []
    if not tiers:
        return errors
    ordered = sorted(tiers, key=lambda t: t.min_qty)
    if ordered[0].min_qty != 1:
        errors.append("The first tier must start at qty 1.")
    for i, tier in enumerate(ordered):
        if tier.min_qty < 1:
            errors.append(f"Tier {tier.label}: min qty must be at least 1.")
        if tier.max_qty is not None and tier.max_qty < tier.min_qty:
            errors.append(f"Tier {tier.label}: max qty is below min qty.")
        if tier.opening_price <= 0:
            errors.append(f"Tier {tier.label}: opening price must be positive.")
        if tier.floor_price is not None and tier.floor_price > tier.opening_price:
            errors.append(f"Tier {tier.label}: floor is above the opening price.")
        if i == len(ordered) - 1:
            if tier.max_qty is not None:
                errors.append(f"Tier {tier.label}: the last tier must have no upper limit.")
            continue
        nxt = ordered[i + 1]
        if tier.max_qty is None:
            errors.append(f"Tier {tier.label}: only the last tier may have no upper limit.")
        elif nxt.min_qty <= tier.max_qty:
            errors.append(f"Tiers {tier.label} and {nxt.label} overlap.")
        elif nxt.min_qty != tier.max_qty + 1:
            errors.append(f"Gap between tiers {tier.label} and {nxt.label}.")
        if nxt.opening_price > tier.opening_price:
            errors.append(f"Tier {nxt.label}: opening price is higher than tier {tier.label}.")
        if nxt.floor_price is not None and tier.floor_price is not None and nxt.floor_price > tier.floor_price:
            errors.append(f"Tier {nxt.label}: floor is higher than tier {tier.label}.")
    return errors
