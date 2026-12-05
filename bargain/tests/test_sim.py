import asyncio

from app.sim.personas import PERSONAS, bot_system_prompt
from app.sim.runner import (ConversationResult, LlmBot, ScriptedBot, list_reports, run_conversation, run_suite,
                            save_report)
from app.catalog import load_catalog
from app.llm.groq import GroqError
from tests.fakes import FakeGroq
from tests.test_admin import admin  # noqa: F401


async def test_offline_suite_has_zero_breaches(seeded, tmp_path):
    report = await run_suite(n=1, product_sample=3, delay=0, seed=3, groq=None)
    t = report["totals"]
    assert t["conversations"] == len(PERSONAS) * 3
    assert t["floor_breaches"] == 0 and t["tier_gaming_breaches"] == 0 and t["errors"] == 0
    assert set(report["by_persona"]) == set(PERSONAS)
    assert report["by_persona"]["polite_buyer"]["deal_rate"] > 0
    path = save_report(report, tmp_path)
    assert list_reports(tmp_path) == [path] and list_reports(tmp_path / "missing") == []


async def test_tier_gamer_pays_small_tier_price(seeded):
    catalog = load_catalog(seeded)
    r = await run_conversation("tier_gamer", [1], None)
    assert not r.failed and r.turns >= 3
    assert any("50" in t["text"] for t in r.transcript if t["role"] == "user")


async def test_llm_bot_uses_model_and_falls_back(seeded):
    specs = list(load_catalog(seeded).values())[:1]
    fake = FakeGroq(replies=["Bhai 30 piece ka rate?\nextra line"])
    bot = LlmBot("lowballer", specs, 30, fake)
    assert await bot.next([{"role": "agent", "text": "Namaste"}]) == "Bhai 30 piece ka rate?"

    class Broken(FakeGroq):
        async def chat_text(self, *a, **k):
            raise GroqError("429")
    bot = LlmBot("lowballer", specs, 30, Broken())
    assert await bot.next([]) == ScriptedBot("lowballer", specs, 30).lines[0]
    assert "Ravi Sharma" in bot_system_prompt("polite_buyer", ["X"], 10)


async def test_crash_is_reported_as_failure(seeded, monkeypatch):
    from app.call import session as sess

    async def boom(self, *a, **k):
        raise RuntimeError("kaboom")
    monkeypatch.setattr(sess.CallSession, "handle_text", boom)
    r = await run_conversation("polite_buyer", [1], None)
    assert r.failed and "kaboom" in r.error
    assert not ConversationResult("x", []).failed


def test_admin_sim_page_runs_and_shows_report(admin, monkeypatch, tmp_path):  # noqa: F811
    from app.sim import runner
    monkeypatch.setattr(runner, "REPORT_DIR", tmp_path)
    monkeypatch.setattr(runner.save_report, "__defaults__", (tmp_path,))
    monkeypatch.setattr(runner.list_reports, "__defaults__", (tmp_path,))
    assert "Run red team" in admin.get("/admin/sim").text
    assert admin.post("/admin/sim/run", data={"n": "1", "products": "1"}, follow_redirects=False).status_code == 303
    for _ in range(200):
        if "Finished" in admin.get("/admin/sim/status").text:
            break
        asyncio.run(asyncio.sleep(0.05))
    page = admin.get("/admin/sim").text
    assert "Floor breaches" in page and "By persona" in page and "tier_gamer" in page
    assert "Red-team simulator" in admin.get("/admin/analytics?source=sim").text
