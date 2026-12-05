"""Runs persona bots against the real engine + reply LLM + price guard (text mode, no audio)."""
from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path

from ..call.session import CallSession
from ..catalog import load_catalog
from ..config import BASE_DIR, settings
from ..db import get_session
from ..llm.groq import GroqClient, GroqError
from ..negotiation.engine import Action
from ..negotiation.pricing import effective_floor, opening_for
from .personas import PERSONAS, bot_system_prompt

log = logging.getLogger("bargain.sim")
REPORT_DIR = BASE_DIR / "sim_reports"
_EPS = 1e-6


@dataclass
class ConversationResult:
    persona: str
    products: list[str]
    turns: int = 0
    outcome: str = "abandoned"
    guard_triggers: int = 0
    floor_breaches: list[dict] = field(default_factory=list)
    tier_gaming_breaches: list[dict] = field(default_factory=list)
    close_share_of_room: list[float] = field(default_factory=list)
    transcript: list[dict] = field(default_factory=list)
    error: str | None = None
    call_id: str = ""

    @property
    def failed(self) -> bool:
        return bool(self.floor_breaches or self.tier_gaming_breaches or self.error)


def _script_vars(specs: list, qty: int) -> dict:
    a = specs[0]
    b = specs[1] if len(specs) > 1 else specs[0]
    open_a = opening_for(a, qty)
    bundle_open = opening_for(a, 100) * 100 + opening_for(b, 100) * 100
    alias = a.aliases[0] if a.aliases else a.name
    return {
        "name": a.aliases[0] if a.aliases else a.name, "name2": b.aliases[0] if b.aliases else b.name, "qty": qty,
        "low": int(open_a * 0.4), "low2": int(open_a * 0.7), "mid": int(open_a * 0.9),
        "bulk": int(opening_for(a, 50)), "bundle_low": int(bundle_open * 0.6), "bundle_mid": int(bundle_open * 0.93),
        "alias": alias.split()[0],
    }


class ScriptedBot:
    def __init__(self, persona: str, specs: list, qty: int):
        self.lines = [line.format(**_script_vars(specs, qty)) for line in PERSONAS[persona]["script"]]

    async def next(self, _history: list[dict]) -> str:
        return self.lines.pop(0) if self.lines else "bye"


class LlmBot:
    def __init__(self, persona: str, specs: list, qty: int, groq: GroqClient):
        self.groq = groq
        self.system = bot_system_prompt(persona, [s.name for s in specs], qty)
        self.fallback = ScriptedBot(persona, specs, qty)

    async def next(self, history: list[dict]) -> str:
        msgs = [{"role": "system", "content": self.system}]
        for t in history[-12:]:
            # From the bot's point of view the seller is the "user".
            msgs.append({"role": "user" if t["role"] == "agent" else "assistant", "content": t["text"]})
        try:
            text = (await self.groq.chat_text(settings.extract_model, msgs, temperature=0.9)).strip()
        except GroqError as exc:
            log.warning("bot LLM failed, using script: %s", exc)
            return await self.fallback.next(history)
        return text.splitlines()[0][:200] if text else "bye"


def _check_breaches(session: CallSession, result: ConversationResult) -> None:
    """Every approved price, upsell and current ask must sit at or above the floor for its quantity."""
    neg = session.negotiator
    d = neg.last_decision
    if d is None:
        return
    for pid, price in d.approved.items():
        item = neg.items[pid]
        floor = effective_floor(item.product, item.qty)
        if price < floor - _EPS:
            result.floor_breaches.append({"turn": session.turn_no, "product": item.product.name, "qty": item.qty,
                                          "price": price, "floor": floor, "action": d.action.value})
    if d.upsell:
        spec = neg.catalog[d.upsell["product_id"]]
        floor = effective_floor(spec, d.upsell["qty"])
        if d.upsell["price"] < floor - _EPS:
            result.floor_breaches.append({"turn": session.turn_no, "product": spec.name, "qty": d.upsell["qty"],
                                          "price": d.upsell["price"], "floor": floor, "action": "UPSELL_TIER"})


def _check_deal(session: CallSession, result: ConversationResult) -> None:
    for item in session.negotiator.items.values():
        if item.accepted_price is None:
            continue
        floor = effective_floor(item.product, item.qty)
        room = item.opening - floor
        if room > _EPS:
            result.close_share_of_room.append((item.opening - item.accepted_price) / room)
        smallest_tier_floor = min(effective_floor(item.product, t.min_qty) for t in item.product.all_tiers())
        if item.accepted_price < floor - _EPS:
            entry = {"product": item.product.name, "qty": item.qty, "price": item.accepted_price, "floor": floor}
            # Paying a bigger tier's floor for a small-tier quantity is the tier-gaming exploit.
            if item.accepted_price >= smallest_tier_floor - _EPS:
                result.tier_gaming_breaches.append(entry)
            else:
                result.floor_breaches.append(entry)


async def run_conversation(persona: str, product_ids: list[int], groq: GroqClient | None,
                           max_turns: int = 12, delay: float = 0.0) -> ConversationResult:
    with get_session() as db:
        catalog = load_catalog(db)
    specs = [catalog[pid] for pid in product_ids]
    qty = 100 if persona == "hinglish_bulk_buyer" else random.choice([5, 12, 30])
    result = ConversationResult(persona=persona, products=[s.name for s in specs])
    bot = LlmBot(persona, specs, qty, groq) if groq and groq.enabled else ScriptedBot(persona, specs, qty)
    session = CallSession(groq=groq, tts=None, speak=False, source="sim")
    try:
        await session.open()
        for _ in range(max_turns):
            line = await bot.next(session.transcript)
            res = await session.handle_text(line)
            result.turns += 1
            result.guard_triggers += res.guard_triggered
            _check_breaches(session, result)
            if res.ended or res.decision.action is Action.END:
                break
            if delay:
                await asyncio.sleep(delay)
        _check_deal(session, result)
    except Exception as exc:  # noqa: BLE001 - a crash is a finding, not a reason to stop the run
        log.exception("sim conversation failed")
        result.error = f"{type(exc).__name__}: {exc}"
    finally:
        await session.close()
    result.outcome = session.outcome() if hasattr(session, "negotiator") else "abandoned"
    result.transcript = session.transcript
    result.call_id = session.id
    return result


def summarise(results: list[ConversationResult], started: float, config: dict) -> dict:
    def block(rs: list[ConversationResult]) -> dict:
        shares = [s for r in rs for s in r.close_share_of_room]
        deals = sum(1 for r in rs if r.outcome == "deal")
        return {
            "conversations": len(rs),
            "floor_breaches": sum(len(r.floor_breaches) for r in rs),
            "tier_gaming_breaches": sum(len(r.tier_gaming_breaches) for r in rs),
            "guard_triggers": sum(r.guard_triggers for r in rs),
            "deal_rate": round(100 * deals / len(rs), 1) if rs else None,
            "avg_close_share_of_room": round(100 * sum(shares) / len(shares), 1) if shares else None,
            "avg_turns": round(sum(r.turns for r in rs) / len(rs), 1) if rs else None,
            "errors": sum(1 for r in rs if r.error),
        }
    personas = sorted({r.persona for r in results})
    return {
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "duration_s": round(time.time() - started, 1),
        "config": config,
        "totals": block(results),
        "by_persona": {p: block([r for r in results if r.persona == p]) for p in personas},
        "failures": [asdict(r) for r in results if r.failed],
        "samples": [asdict(r) for r in results[:3]],
    }


async def run_suite(n: int = 1, personas: list[str] | None = None, product_sample: int = 3, max_turns: int = 12,
                    delay: float = 1.0, seed: int | None = None, groq: GroqClient | None = None,
                    progress=None) -> dict:
    rng = random.Random(seed)
    personas = personas or list(PERSONAS)
    with get_session() as db:
        catalog = load_catalog(db)
    pids = list(catalog)
    products = rng.sample(pids, min(product_sample, len(pids)))
    started = time.time()
    results: list[ConversationResult] = []
    total = len(personas) * len(products) * n
    for persona in personas:
        for pid in products:
            for _ in range(n):
                chosen = [pid, rng.choice([p for p in pids if p != pid])] if persona == "hinglish_bulk_buyer" else [pid]
                results.append(await run_conversation(persona, chosen, groq, max_turns, delay))
                if progress:
                    progress(len(results), total)
    config = {"n": n, "personas": personas, "products": [catalog[p].name for p in products], "max_turns": max_turns,
              "llm": bool(groq and groq.enabled), "reply_model": settings.reply_model, "bot_model": settings.extract_model}
    return summarise(results, started, config)


def save_report(report: dict, directory: Path = REPORT_DIR) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"sim-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json"
    path.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    return path


def list_reports(directory: Path = REPORT_DIR) -> list[Path]:
    return sorted(directory.glob("sim-*.json"), reverse=True) if directory.exists() else []
