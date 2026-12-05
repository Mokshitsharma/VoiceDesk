"""Text-to-speech: edge-tts (free), Piper fallback, silent fallback. Plus a pre-cached filler bank."""
from __future__ import annotations

import asyncio
import logging
import random
import shutil
import subprocess
import time
from collections import OrderedDict

from ..config import settings
from ..llm.lang import voice_for

log = logging.getLogger("bargain.tts")


class SilentTTS:
    name = "silent"

    async def synth(self, text: str, lang: str) -> tuple[bytes, str]:
        return b"", "audio/mpeg"


class EdgeTTS:
    name = "edge"

    async def synth(self, text: str, lang: str) -> tuple[bytes, str]:
        import edge_tts  # imported lazily: tests and the simulator never need it

        communicate = edge_tts.Communicate(text, voice_for(lang), rate="+0%")
        audio = bytearray()
        async for chunk in communicate.stream():
            if chunk.get("type") == "audio":
                audio.extend(chunk["data"])
        if not audio:
            raise RuntimeError("edge-tts returned no audio")
        return bytes(audio), "audio/mpeg"


class PiperTTS:
    name = "piper"

    def __init__(self, binary: str, voice: str):
        self.binary = binary
        self.voice = voice

    @property
    def available(self) -> bool:
        return bool(self.voice) and bool(shutil.which(self.binary or "piper"))

    async def synth(self, text: str, lang: str) -> tuple[bytes, str]:
        def run() -> bytes:
            proc = subprocess.run([self.binary or "piper", "--model", self.voice, "--output_file", "-"],
                                  input=text.encode("utf-8"), capture_output=True, timeout=20, check=True)
            return proc.stdout
        return await asyncio.to_thread(run), "audio/wav"


class TtsChain:
    """Try providers in order; a provider that fails 3 times in a row is skipped for 60 s."""

    CACHE_SIZE = 400

    def __init__(self, providers: list):
        self.providers = providers
        self.failures: dict[str, int] = {}
        self.open_until: dict[str, float] = {}
        # Same text in the same voice sounds the same: keep recent clips so stock phrases play instantly.
        self.cache: OrderedDict[tuple[str, str], tuple[bytes, str]] = OrderedDict()

    async def warm(self, texts: list[str], lang: str) -> None:
        for text in texts:
            await self.synth(text, lang)

    async def synth(self, text: str, lang: str) -> tuple[bytes, str]:
        key = (voice_for(lang), text)
        if key in self.cache:
            self.cache.move_to_end(key)
            return self.cache[key]
        out = await self._synth(text, lang)
        if out[0]:
            self.cache[key] = out
            while len(self.cache) > self.CACHE_SIZE:
                self.cache.popitem(last=False)
        return out

    async def _synth(self, text: str, lang: str) -> tuple[bytes, str]:
        for p in self.providers:
            if self.open_until.get(p.name, 0) > time.monotonic():
                continue
            try:
                out = await p.synth(text, lang)
                self.failures[p.name] = 0
                return out
            except Exception as exc:  # noqa: BLE001 - any provider error means "try the next one"
                n = self.failures.get(p.name, 0) + 1
                self.failures[p.name] = n
                log.warning("tts %s failed (%d): %s", p.name, n, exc)
                if n >= 3:
                    self.open_until[p.name] = time.monotonic() + 60
        return b"", "audio/mpeg"


def build_tts() -> TtsChain:
    providers: list = []
    if settings.tts_provider == "edge":
        providers.append(EdgeTTS())
    piper = PiperTTS(settings.piper_bin, settings.piper_voice)
    if settings.tts_provider in ("edge", "piper") and piper.available:
        providers.append(piper)
    providers.append(SilentTTS())
    return TtsChain(providers)


FILLERS = {"hi": ["हम्म,", "अच्छा,"], "hinglish": ["हम्म,", "अच्छा,"], "en": ["Okay,", "Hmm,"]}


class FillerBank:
    """Short acknowledgements played the moment the customer stops talking, cached after first synthesis."""

    def __init__(self, tts: TtsChain):
        self.tts = tts
        self.cache: dict[str, list[tuple[bytes, str]]] = {}

    async def warm(self) -> None:
        for lang in FILLERS:
            await self._load(lang)

    async def _load(self, lang: str) -> list[tuple[bytes, str]]:
        if lang not in self.cache:
            clips = []
            for text in FILLERS.get(lang, FILLERS["en"]):
                audio, mime = await self.tts.synth(text, lang)
                if audio:
                    clips.append((audio, mime))
            self.cache[lang] = clips
        return self.cache[lang]

    async def pick(self, lang: str) -> tuple[bytes, str] | None:
        clips = await self._load(lang)
        return random.choice(clips) if clips else None
