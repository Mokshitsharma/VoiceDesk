import os

os.environ.setdefault("ADMIN_PASSWORD", "test-admin")
os.environ.setdefault("GROQ_API_KEY", "")
os.environ.setdefault("TTS_PROVIDER", "silent")
os.environ.setdefault("SEED_ON_BOOT", "false")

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
