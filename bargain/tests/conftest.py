import os

os.environ.setdefault("ADMIN_PASSWORD", "test-admin")
os.environ.setdefault("GROQ_API_KEY", "")
os.environ.setdefault("TTS_PROVIDER", "silent")
os.environ.setdefault("SEED_ON_BOOT", "false")
os.environ.setdefault("REPLY_MODE", "llm")  # most tests script the reply LLM; fast-mode tests switch it on
import tempfile  # noqa: E402
os.environ.setdefault("RECORDINGS_DIR", tempfile.mkdtemp(prefix="bargain-rec-"))

import pytest  # noqa: E402

from app.db import get_session, init_engine  # noqa: E402
from app.seed import seed  # noqa: E402


@pytest.fixture
def db():
    init_engine("sqlite://")
    with get_session() as session:
        yield session


@pytest.fixture
def seeded(db):
    seed(db, demo_calls=False)
    return db
