"""End-of-call 1-5 score: API rules, analytics and the column migration for old databases."""
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from app.analytics import compute
from app.config import settings
from app.db import _add_missing_columns, get_session
from app.main import create_app
from app.models import Call, utcnow


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "database_url", "sqlite://")
    monkeypatch.setattr(settings, "seed_on_boot", False)
    with TestClient(create_app()) as c:
        yield c


def add_call(cid: str, source: str = "web", age: timedelta = timedelta(0)) -> None:
    with get_session() as db:
        db.add(Call(id=cid, source=source, started_at=utcnow() - age, outcome="deal"))
        db.commit()


def test_rating_saved_once(client):
    add_call("c1")
    r = client.post("/api/calls/c1/rating", json={"score": 4, "solved": True, "comment": " fast reply "})
    assert r.status_code == 200
    with get_session() as db:
        call = db.get(Call, "c1")
        assert (call.rating, call.solved, call.feedback) == (4, True, "fast reply") and call.rated_at
    assert client.post("/api/calls/c1/rating", json={"score": 1}).status_code == 409


@pytest.mark.parametrize("body", [{"score": 0}, {"score": 6}, {"score": "5"}, {"score": True}, {"score": 3.5},
                                  {"score": 3, "solved": "yes"}, {}])
def test_rating_rejects_bad_input(client, body):
    add_call("c2")
    assert client.post("/api/calls/c2/rating", json=body).status_code == 422


def test_rating_only_for_recent_web_calls(client):
    add_call("bot", source="sim")
    add_call("old", age=timedelta(days=2))
    assert client.post("/api/calls/bot/rating", json={"score": 5}).status_code == 404
    assert client.post("/api/calls/nope/rating", json={"score": 5}).status_code == 404
    assert client.post("/api/calls/old/rating", json={"score": 5}).status_code == 410


def test_analytics_counts_scores_and_solved(seeded):
    for cid, score, solved in [("a", 5, True), ("b", 4, True), ("c", 1, False), ("d", None, None)]:
        seeded.add(Call(id=cid, source="web", started_at=utcnow(), outcome="deal", rating=score, solved=solved))
    seeded.commit()
    s = compute(seeded, ("web",))
    assert s["rated"] == 3 and s["avg_rating"] == 3.33
    assert s["rating_dist"] == {"1": 1, "2": 0, "3": 0, "4": 1, "5": 1}
    assert (s["solved"], s["unsolved"], s["solved_rate"]) == (2, 1, 66.7)


def test_old_database_gets_new_columns(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'old.db').as_posix()}")
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE call (id VARCHAR(36) PRIMARY KEY, outcome VARCHAR(12))")
        conn.exec_driver_sql("INSERT INTO call VALUES ('x', 'deal')")
    _add_missing_columns(engine)
    _add_missing_columns(engine)  # second run is a no-op
    with engine.begin() as conn:
        cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(call)")}
        assert {"rating", "solved", "feedback", "rated_at"} <= cols
        assert conn.exec_driver_sql("SELECT outcome FROM call").scalar() == "deal"
