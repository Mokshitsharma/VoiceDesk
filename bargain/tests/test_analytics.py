from app.analytics import compute, percentile
from app.call.session import CallSession
from tests.test_admin import admin  # noqa: F401  (fixture)


def test_percentile():
    assert percentile([], 50) is None
    assert percentile([100, 200, 300, 400], 50) == 250
    assert percentile([100], 90) == 100


async def _run_call(texts, phone=None, source="web"):
    s = CallSession(groq=None, typed_phone=phone, source=source)
    await s.open()
    for t in texts:
        await s.handle_text(t)
    await s.close()
    return s


async def test_compute_metrics(seeded):
    base = compute(seeded)
    assert base["calls"] == 7 and base["win_rate"] == 100.0 and base["tier_mix"]
    assert set(base["tier_mix"]) <= {"1-9", "10-49", "50+"}
    await _run_call(["type c cable 5 piece", "100 mein do", "ok done"], phone="9826012345")
    await _run_call(["type c cable 5 piece", "20 mein do", "20 mein do", "20 mein do", "bye"])
    await _run_call(["type c cable 5 piece"])
    s = compute(seeded, ("web",))
    assert s["calls"] == 3 and s["outcomes"] == {"deal": 1, "no_deal": 1, "abandoned": 1}
    assert s["win_rate"] == 33.3 and s["avg_rounds_to_close"] == 3
    assert s["avg_discount_of_room"] == round(100 * (120 - 115) / (120 - 90), 1)
    assert s["deals_at_floor"] == 0 and s["languages"] and s["objections"].get("price_high")
    assert s["returning"] == 0 and s["new"] == 3  # first web call for Imran within this source filter
    assert s["first_audio_p50"] is not None and s["latency_samples"] > 0
    assert compute(seeded, ("web", "seed"))["returning"] >= 1


async def test_upsell_success_counted(seeded):
    turns = ["type c cable 5 piece"] + ["thoda kam karo"] * 5 + ["85 mein do", "ok done"]
    await _run_call(turns)
    s = compute(seeded, ("web",))
    assert s["upsell_offered"] == 1 and s["upsell_success"] == 100.0


def test_analytics_and_call_pages(admin):  # noqa: F811
    page = admin.get("/admin/analytics").text
    assert "Win rate" in page and "chart.js@4" in page and "profit" not in page.lower()
    assert "Red-team simulator" in admin.get("/admin/analytics?source=sim").text
    assert admin.get("/admin/analytics?source=bogus").status_code == 200
    calls = admin.get("/admin/calls").text
    assert ">demo<" in calls and "Received" in calls
    import re
    cid = re.search(r'/admin/calls/([0-9a-f-]{36})', calls).group(1)
    detail = admin.get(f"/admin/calls/{cid}").text
    assert "Decision timeline" in detail and "Transcript" in detail
    assert admin.get("/admin/calls/nope").status_code == 404


def test_call_detail_with_timeline(admin):  # noqa: F811
    with admin.websocket_connect("/ws/call") as ws:
        ws.send_json({"type": "start"})
        for _ in range(10):
            if ws.receive_json()["type"] == "state":
                break
        ws.send_json({"type": "text", "text": "type c cable 5 piece kitne ka"})
        for _ in range(10):
            if ws.receive_json()["type"] == "state":
                break
        ws.send_json({"type": "hangup"})
    calls = admin.get("/admin/calls?source=web").text
    import re
    cid = re.search(r'/admin/calls/([0-9a-f-]{36})', calls).group(1)
    detail = admin.get(f"/admin/calls/{cid}").text
    assert "ANSWER" in detail and "₹120" in detail and "type c cable 5 piece kitne ka" in detail
