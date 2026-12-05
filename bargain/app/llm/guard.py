"""Price guard: the last check before any sentence reaches TTS.

Any price-like number below the engine's approved price that is not the
customer's own offer, a list/opening/tier price or a price already quoted makes
the whole sentence get replaced by a safe template quoting the approved price.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

from .numbers import find_numbers

log = logging.getLogger("bargain.guard")

_PRICE_BEFORE = re.compile(r"(₹|\brs\.?|\binr|\brupees?|रु\.?)\s*$", re.I)
_PRICE_AFTER = re.compile(r"^\s*(/-|₹|rs\b|rupees?\b|rupaye\b|rupay\b|रुपये|रुपए|रुपया|ka rate|का rate|per\s+(piece|pc|unit)|प्रति)", re.I)
_UNIT_AFTER = re.compile(
    r"^\s*(pcs?\b|pieces?\b|peace\b|पीस|nag\b|नग|units?\b|box\b|boxes\b|dabba|डब्बा|packets?\b|%|percent|प्रतिशत|"
    r"din\b|दिन|मिनट|days?\b|mahin|महीन|months?\b|saal\b|साल|years?\b|ghant|घंट|hours?\b|minutes?\b|mins?\b|"
    r"watt|w\b|mah\b|gb\b|mm\b|m\b|meter|metre|h\b|x\b|\+|baje|बजे|number|नंबर|tier)",
    re.I,
)
_PERCENT_AFTER = re.compile(r"^\s*(%|percent|प्रतिशत)", re.I)
# A customer's own low offer may be echoed back only while refusing it ("₹150 nahi ho payega").
_REFUSAL = re.compile(r"(nahi|nahin|नहीं|नही|not\b|no\b|can't|cannot|won't|mushkil|मुश्किल|too low|bahut kam|बहुत कम|possible nahi|sorry)", re.I)
_PHONE = re.compile(r"\+?\d[\d\s\-]{8,}\d")
_EPS = 0.51


@dataclass
class GuardContext:
    approved_min: float | None
    allowed: set[float] = field(default_factory=set)
    quantities: set[int] = field(default_factory=set)
    product_names: list[str] = field(default_factory=list)
    collecting: bool = False
    safe_sentence: str = ""
    customer_offers: set[float] = field(default_factory=set)
    # (names, list prices) of catalog products NOT in the cart: their prices are allowed only in a
    # sentence that names that product, so "₹50" for a ₹120 cable can't hide behind another item's list price.
    named_prices: list[tuple[tuple[str, ...], set[float]]] = field(default_factory=list)


@dataclass
class GuardResult:
    text: str
    triggered: bool
    offending: list[float] = field(default_factory=list)
    original: str = ""


def _mask(sentence: str, ctx: GuardContext) -> str:
    masked = sentence
    for name in sorted(ctx.product_names, key=len, reverse=True):
        if name:
            masked = re.sub(re.escape(name), lambda m: " " * len(m.group(0)), masked, flags=re.I)
    return _PHONE.sub(lambda m: " " * len(m.group(0)) if sum(c.isdigit() for c in m.group(0)) >= 10 else m.group(0), masked)


def price_numbers(sentence: str, ctx: GuardContext) -> list[tuple[float, bool]]:
    """(value, is_percent) for every number in the sentence that reads as a price (or a discount %)."""
    masked = _mask(sentence, ctx)
    if ctx.collecting:
        masked = re.sub(r"\d{2}-\d{3}-\d{5}", lambda m: " " * len(m.group(0)), masked)
    out: list[tuple[float, bool]] = []
    for hit in find_numbers(masked):
        if hit.from_words and hit.value < 10:
            continue  # "do", "ek": far more often a verb or article than a price
        before, after = masked[: hit.start], masked[hit.end:]
        raw = masked[hit.start: hit.end]
        if _PERCENT_AFTER.match(after):
            if hit.value != 100:
                out.append((hit.value, True))
            continue
        marked = bool(_PRICE_BEFORE.search(before) or _PRICE_AFTER.match(after) or raw.startswith("₹"))
        if not marked:
            if _UNIT_AFTER.match(after) or re.match(r"^[A-Za-z]", after):
                continue
            if hit.value < 10:
                continue
            if ctx.collecting and int(hit.value) in ctx.quantities:
                continue
        out.append((hit.value, False))
    return out


def _is_allowed(value: float, allowed: set[float]) -> bool:
    return any(abs(value - a) <= _EPS for a in allowed)


class PriceGuard:
    def __init__(self) -> None:
        self.triggers: list[dict] = []

    def check(self, sentence: str, ctx: GuardContext) -> GuardResult:
        offending = []
        found = price_numbers(sentence, ctx)
        low = sentence.lower()
        allowed = set(ctx.allowed)
        named_min: float | None = None
        for names, prices in ctx.named_prices:
            if prices and any(n.lower() in low for n in names if n):
                allowed |= prices
                named_min = min(prices) if named_min is None else min(named_min, min(prices))
        for value, is_percent in found:
            if is_percent:
                offending.append(value)  # the engine never offers % discounts; any % is invented
                continue
            if _is_allowed(value, allowed):
                continue
            if _is_allowed(value, ctx.customer_offers) and (
                    _REFUSAL.search(sentence) or any(_is_allowed(v, {ctx.approved_min or -1}) for v, _ in found)):
                continue
            if ctx.approved_min is None or value < ctx.approved_min - _EPS:
                offending.append(value)
            elif named_min is not None and value < named_min - _EPS:
                offending.append(value)  # an invented discount on another product the sentence names
        if not offending:
            return GuardResult(sentence, False, original=sentence)
        event = {"sentence": sentence, "offending": offending, "approved_min": ctx.approved_min,
                 "replacement": ctx.safe_sentence}
        self.triggers.append(event)
        log.warning("price guard triggered: %s", event)
        return GuardResult(ctx.safe_sentence, True, offending, sentence)
