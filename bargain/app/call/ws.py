"""WebSocket transport for browser calls.

Protocol (same shape as VoiceDesk's /call/connect: JSON control messages + binary audio):
  client -> {"type":"start","phone"?,"vendor_view"?,"speak"?}   must be the first message
  client -> binary WAV (16 kHz mono, one utterance from Silero VAD)
  client -> {"type":"text","text":...} | {"type":"barge_in"} | {"type":"vendor_view","on":bool} | {"type":"hangup"}
  server -> ready | user_text | agent_text | state | latency | error | end | stop_audio
  server -> {"type":"audio","mime":...,"turn":n} immediately followed by one binary MP3/WAV message
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from urllib.parse import urlparse

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..config import settings
from .session import CallSession

log = logging.getLogger("bargain.ws")
router = APIRouter()
MAX_CONCURRENT_CALLS = 8
START_TIMEOUT_S = 10
_active = 0


def origin_ok(ws: WebSocket) -> bool:
    """Same-origin only (as in VoiceDesk): a page on another site must not drive calls through this server."""
    origin = ws.headers.get("origin")
    if not origin:
        return True  # non-browser clients (tests, CLI)
    return urlparse(origin).netloc == ws.headers.get("host")


@router.websocket("/ws/call")
async def call_ws(ws: WebSocket) -> None:
    global _active
    if not origin_ok(ws):
        await ws.close(code=1008)
        return
    await ws.accept()
    if _active >= MAX_CONCURRENT_CALLS:
        await ws.send_json({"type": "error", "message": "All lines are busy, try again in a minute."})
        await ws.close(code=1013)
        return
    try:
        start = await asyncio.wait_for(ws.receive_json(), START_TIMEOUT_S)
    except (asyncio.TimeoutError, ValueError, WebSocketDisconnect, KeyError):
        with contextlib.suppress(Exception):
            await ws.close(code=1008)
        return
    if not isinstance(start, dict) or start.get("type") != "start":
        await ws.close(code=1008)
        return

    _active += 1
    lock = asyncio.Lock()

    async def emit(msg: dict) -> None:
        async with lock:
            await ws.send_json(msg)

    async def emit_audio(audio: bytes, mime: str, turn: int) -> None:
        async with lock:
            await ws.send_json({"type": "audio", "mime": mime, "turn": turn, "bytes": len(audio)})
            await ws.send_bytes(audio)

    app = ws.app
    phone = str(start.get("phone") or "")[:20] or None
    session = CallSession(groq=app.state.groq, tts=app.state.tts, fillers=app.state.fillers, emit=emit,
                          emit_audio=emit_audio, typed_phone=phone, vendor_view=bool(start.get("vendor_view")),
                          speak=start.get("speak", True) is not False)
    current: asyncio.Task | None = None

    async def cancel_current() -> None:
        nonlocal current
        if current and not current.done():
            current.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await current
        current = None

    async def run(coro) -> None:
        nonlocal current
        await cancel_current()
        current = asyncio.create_task(coro)

    try:
        await session.prepare()
        await run(session.greet())  # a turn task like any other, so barge-in can cut the greeting short
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break
            if message.get("bytes") is not None:
                audio = message["bytes"]
                if not audio or len(audio) > settings.max_audio_bytes:
                    await emit({"type": "error", "message": "Audio chunk rejected (empty or too long)."})
                    continue
                await run(session.handle_audio(audio))
                continue
            try:
                msg = json.loads(message.get("text") or "{}")
            except ValueError:
                continue
            kind = msg.get("type") if isinstance(msg, dict) else None
            if kind == "text" and str(msg.get("text") or "").strip():
                await run(session.handle_text(str(msg["text"])))
            elif kind == "barge_in":
                await cancel_current()
                await emit({"type": "stop_audio"})
            elif kind == "vendor_view":
                await session.set_vendor_view(bool(msg.get("on")))
            elif kind == "hangup":
                break
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001 - never let one call crash the server
        log.exception("call %s failed", session.id)
    finally:
        await cancel_current()
        await session.close()
        _active -= 1
        with contextlib.suppress(Exception):
            await ws.close()
