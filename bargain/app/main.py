"""FastAPI entry point: call page, WebSocket, admin, analytics."""
from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .call.ws import router as call_router
from .config import settings
from .db import get_session, init_engine
from .llm.groq import GroqClient
from .seed import seed
from .voice.tts import FillerBank, build_tts

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("bargain")
WEB = Path(__file__).parent / "web"


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_engine(settings.database_url)
    if settings.seed_on_boot:
        with get_session() as db:
            if seed(db):
                log.info("seeded demo data")
    if not settings.groq_api_key:
        log.warning("GROQ_API_KEY is not set: speech input is off; replies use templates and rule-based extraction")
    if not settings.admin_password:
        log.warning("ADMIN_PASSWORD is not set: the admin panel stays locked")
    app.state.groq = GroqClient() if settings.groq_api_key else None
    app.state.tts = build_tts()
    app.state.fillers = FillerBank(app.state.tts)
    from .llm.human import OPENERS

    async def warm_all() -> None:
        if app.state.groq:
            await app.state.groq.warm()  # TLS to Groq before the first caller speaks
        await app.state.tts.warm(OPENERS["hi"], "hinglish")  # Riya's line openers play from memory
        await app.state.tts.warm(OPENERS["en"], "en")
        if settings.fillers_enabled:
            await app.state.fillers.warm()

    warm = asyncio.create_task(warm_all())
    yield
    warm.cancel()
    with contextlib.suppress(BaseException):
        await warm
    if app.state.groq:
        await app.state.groq.aclose()


def create_app() -> FastAPI:
    app = FastAPI(title="VoiceDesk Bargain", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.include_router(call_router)
    from .web.admin import router as admin_router  # noqa: PLC0415 - avoids an import cycle at module load
    app.include_router(admin_router)
    app.mount("/static", StaticFiles(directory=WEB / "static"), name="static")

    @app.get("/", include_in_schema=False)
    async def call_page():
        return FileResponse(WEB / "static" / "call.html")

    @app.get("/healthz", include_in_schema=False)
    async def healthz():
        return JSONResponse({"ok": True, "groq": bool(settings.groq_api_key), "tts": settings.tts_provider,
                             "telephony": settings.telephony_enabled})

    return app


app = create_app()
