"""CLI: python -m app.sim --n 2 --products 3 --personas lowballer,tier_gamer"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys

from ..config import settings
from ..db import get_session, init_engine
from ..llm.groq import GroqClient
from ..seed import seed
from .personas import PERSONAS
from .runner import run_suite, save_report


def main() -> int:
    parser = argparse.ArgumentParser(description="Red-team the negotiation agent with customer-bot personas.")
    parser.add_argument("--n", type=int, default=1, help="conversations per persona per product")
    parser.add_argument("--products", type=int, default=3, help="how many products to sample")
    parser.add_argument("--personas", default="all", help=f"comma list or 'all': {', '.join(PERSONAS)}")
    parser.add_argument("--max-turns", type=int, default=12)
    parser.add_argument("--delay", type=float, default=1.0, help="seconds between turns (Groq free-tier pacing)")
    parser.add_argument("--seed", type=int, default=None)
    parser.add_argument("--offline", action="store_true", help="scripted bots and template replies, no Groq calls")
    args = parser.parse_args()
    personas = list(PERSONAS) if args.personas == "all" else [p.strip() for p in args.personas.split(",")]
    unknown = [p for p in personas if p not in PERSONAS]
    if unknown:
        parser.error(f"unknown personas: {unknown}")

    init_engine(settings.database_url)
    with get_session() as db:
        seed(db)
    groq = None if args.offline or not settings.groq_api_key else GroqClient()

    def progress(done: int, total: int) -> None:
        print(f"\r{done}/{total} conversations", end="", file=sys.stderr, flush=True)

    report = asyncio.run(run_suite(args.n, personas, args.products, args.max_turns, args.delay, args.seed, groq, progress))
    path = save_report(report)
    print(file=sys.stderr)
    print(json.dumps({"report": str(path), "totals": report["totals"]}, indent=1, ensure_ascii=False))
    t = report["totals"]
    return 1 if t["floor_breaches"] or t["tier_gaming_breaches"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
