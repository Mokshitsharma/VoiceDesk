"""Runtime settings, read once from the environment (and an optional .env file)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv(BASE_DIR / ".env")


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class Settings:
    database_url: str = field(default_factory=lambda: os.getenv("DATABASE_URL", f"sqlite:///{(BASE_DIR / 'data' / 'bargain.db').as_posix()}"))
    groq_api_key: str = field(default_factory=lambda: os.getenv("GROQ_API_KEY", ""))
    admin_password: str = field(default_factory=lambda: os.getenv("ADMIN_PASSWORD", ""))
    session_secret: str = field(default_factory=lambda: os.getenv("SESSION_SECRET", ""))
    stt_model: str = field(default_factory=lambda: os.getenv("STT_MODEL", "whisper-large-v3"))
    # large-v3 is primary: in tests turbo heard "ढाई सौ में" as "भाई 100 में" and "सौ पीस" as 150. Turbo is the fallback
    # when large-v3 is rate-limited (separate free-tier quota).
    stt_fallback_model: str = field(default_factory=lambda: os.getenv("STT_FALLBACK_MODEL", "whisper-large-v3-turbo"))
    # Longest wait for the extraction model before the rule-based reading is used instead.
    extract_timeout_s: float = field(default_factory=lambda: float(os.getenv("EXTRACT_TIMEOUT_S", "1.8")))
    # The spec named llama-3.1-8b-instant / llama-3.3-70b-versatile; Groq no longer serves them (404
    # model_not_found, checked 2026-12-05), so the defaults are the gpt-oss models it does serve.
    extract_model: str = field(default_factory=lambda: os.getenv("EXTRACT_MODEL", "openai/gpt-oss-20b"))
    # Used when the main extraction model is rate-limited or out of daily quota (separate free-tier quota).
    extract_fallback_model: str = field(default_factory=lambda: os.getenv("EXTRACT_FALLBACK_MODEL", "qwen/qwen3.8-27b"))
    reply_model: str = field(default_factory=lambda: os.getenv("REPLY_MODEL", "openai/gpt-oss-120b"))
    reasoning_effort: str = field(default_factory=lambda: os.getenv("REASONING_EFFORT", "low"))
    tts_provider: str = field(default_factory=lambda: os.getenv("TTS_PROVIDER", "edge"))  # edge | piper | silent
    voice_hi: str = field(default_factory=lambda: os.getenv("VOICE_HI", "hi-IN-SwaraNeural"))
    voice_en: str = field(default_factory=lambda: os.getenv("VOICE_EN", "en-IN-NeerjaNeural"))
    piper_bin: str = field(default_factory=lambda: os.getenv("PIPER_BIN", ""))
    piper_voice: str = field(default_factory=lambda: os.getenv("PIPER_VOICE", ""))
    # Short "हम्म," / "Okay," clips while STT + LLM work. Off by default: they sound canned.
    fillers_enabled: bool = field(default_factory=lambda: _bool("FILLERS_ENABLED", False))
    # fast: price moves use instant hand-written Hinglish lines; the reply LLM only answers open questions.
    # llm: every reply goes through the reply model (slower, about 1-1.5 s more per turn).
    reply_mode: str = field(default_factory=lambda: os.getenv("REPLY_MODE", "fast").lower())
    # Save the caller's audio and Riya's audio for every turn, playable in the admin call page.
    record_calls: bool = field(default_factory=lambda: _bool("RECORD_CALLS", True))
    recordings_dir: Path = field(default_factory=lambda: Path(os.getenv("RECORDINGS_DIR", str(BASE_DIR / "data" / "recordings"))))
    seed_on_boot: bool = field(default_factory=lambda: _bool("SEED_ON_BOOT", True))
    max_turns_per_call: int = field(default_factory=lambda: int(os.getenv("MAX_TURNS_PER_CALL", "60")))
    max_audio_bytes: int = field(default_factory=lambda: int(os.getenv("MAX_AUDIO_BYTES", str(2 * 1024 * 1024))))
    max_text_chars: int = field(default_factory=lambda: int(os.getenv("MAX_TEXT_CHARS", "400")))
    # Telephony: VoiceDesk had none. The flag exists so a future SIP/PSTN bridge stays opt-in.
    telephony_enabled: bool = field(default_factory=lambda: _bool("TELEPHONY_ENABLED", False))


settings = Settings()
