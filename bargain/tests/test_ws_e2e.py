"""End-to-end over the real WebSocket route, with Groq and TTS mocked."""
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import settings
from app.main import create_app
from app.voice.tts import FillerBank, TtsChain
from tests.fakes import FakeGroq, FakeTTS, ext


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "database_url", "sqlite://")
    monkeypatch.setattr(settings, "seed_on_boot", True)
    app = create_app()
    with TestClient(app) as c:
        tts = TtsChain([FakeTTS()])
        app.state.tts = tts
        app.state.fillers = FillerBank(tts)
        yield c, app


def read_until(ws, kind, limit=60):
    seen = []
    for _ in range(limit):
        msg = ws.receive()
        if msg.get("bytes") is not None:
            seen.append({"type": "_binary", "bytes": msg["bytes"]})
            continue
        import json
        data = json.loads(msg["text"])
        seen.append(data)
        if data["type"] == kind:
            return seen
    raise AssertionError(f"no {kind} in {seen}")


def test_healthz_and_call_page(client):
    c, _ = client
    assert c.get("/healthz").json()["telephony"] is False
    page = c.get("/")
    assert page.status_code == 200 and "vad-web@0.0.31" in page.text and "onnxruntime-web@1.22.0" in page.text


def test_full_call_over_websocket(client, monkeypatch):
    monkeypatch.setattr(settings, "fillers_enabled", True)
    c, app = client
    app.state.groq = FakeGroq(
        transcripts=[("type c cable 5 piece kitne ka", "hi")],
        extractions=[ext("question", [{"name_spoken": "type c cable", "qty": 5}]), ext("haggle", offer=60),
                     ext("accept")],
        replies=["नमस्ते, मैं Riya बोल रही हूँ।", "Type-C cable ₹120 per piece पड़ेगा।",
                 "चलिए ₹50 कर देती हूँ।", "Done, total ₹575। Order किस नाम से book करूँ?"],
    )
    with c.websocket_connect("/ws/call") as ws:
        ws.send_json({"type": "start", "phone": None, "vendor_view": True})
        greeting = read_until(ws, "state")
        assert greeting[0]["type"] == "ready" and greeting[0]["agent_name"] == "Riya"
        meta = [m for m in greeting if m["type"] == "audio"][0]
        binary = [m for m in greeting if m["type"] == "_binary"][0]
        assert meta["mime"] == "audio/mpeg" and binary["bytes"].startswith(b"MP3:")

        ws.send_bytes(b"RIFF....WAVE")
        turn = read_until(ws, "state")
        kinds = [m["type"] for m in turn]
        assert kinds.index("audio") < kinds.index("user_text")  # filler plays before the transcript lands
        assert [m for m in turn if m["type"] == "audio"][0]["turn"] == -1
        state = turn[-1]
        assert state["snapshot"]["items"][0]["floor"] == 90 and state["latency"]["stt_ms"] >= 0

        ws.send_json({"type": "text", "text": "60 mein do"})
        turn = read_until(ws, "state")
        agent = [m for m in turn if m["type"] == "agent_text"]
        assert agent[0]["guarded"] is True and "₹50" not in agent[0]["text"]
        assert turn[-1]["snapshot"]["last_decision"]["action"] == "COUNTER" and turn[-1]["guard_triggers"] == 1

        ws.send_json({"type": "vendor_view", "on": False})
        assert "floor" not in read_until(ws, "state")[-1]["snapshot"]["items"][0]

        ws.send_json({"type": "barge_in"})
        assert read_until(ws, "stop_audio")[-1]["type"] == "stop_audio"

        ws.send_json({"type": "text", "text": "ok done"})
        turn = read_until(ws, "state")
        assert turn[-1]["snapshot"]["phase"] == "collecting" and turn[-1]["capture"] == "name"

        ws.send_bytes(b"x" * (settings.max_audio_bytes + 1))
        assert read_until(ws, "error")[-1]["message"].startswith("Audio chunk rejected")
        ws.send_text("not json")
        ws.send_json({"type": "hangup"})


def test_rejects_cross_origin(client):
    c, _ = client
    with pytest.raises(WebSocketDisconnect) as exc:
        with c.websocket_connect("/ws/call", headers={"origin": "https://evil.example"}) as ws:
            ws.receive_json()
    assert exc.value.code == 1008


def test_first_message_must_be_start(client):
    c, _ = client
    with c.websocket_connect("/ws/call") as ws:
        ws.send_json({"type": "text", "text": "hi"})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_busy_lines(client, monkeypatch):
    c, _ = client
    from app.call import ws as wsmod
    monkeypatch.setattr(wsmod, "_active", wsmod.MAX_CONCURRENT_CALLS)
    with c.websocket_connect("/ws/call") as ws:
        assert ws.receive_json()["type"] == "error"
