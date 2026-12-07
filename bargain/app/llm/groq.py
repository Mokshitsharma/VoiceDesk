"""Minimal async Groq client (OpenAI-compatible API) with 429/5xx backoff for the free tier."""
from __future__ import annotations

import asyncio
import time
import json
import logging
from typing import AsyncIterator

import httpx

from ..config import settings

log = logging.getLogger("bargain.groq")
BASE_URL = "https://api.groq.com/openai/v1"
WHISPER_PROMPT = ("Wholesale mobile accessories call from Indore, in Hindi, English or Hinglish. भाई 50 piece का rate क्या है? "
                  "₹250 में दे दो, थोड़ा कम करो, last price बोलो, ढाई सौ, साढ़े तीन सौ, final, GST bill, pack कर दो. "
                  "Type-C cable, 20W charger, earbuds, power bank.")
# Whisper reads at most ~224 prompt tokens; the catalog names go after the fixed lines, cut to fit.
PROMPT_MAX_CHARS = 600
# What Whisper says on silence, shop noise or a cough. Dropped instead of being bargained with.
_HALLUCINATIONS = {"thank you", "thank you.", "thanks for watching", "thanks for watching!", "you", "bye", "bye.",
                   "धन्यवाद", "धन्यवाद।", "शुक्रिया", "subscribe", "please subscribe", "like and subscribe",
                   "subtitles by the amara.org community", "music", "[music]", "(music)", "♪"}


def whisper_prompt(product_names: list[str] | None = None) -> str:
    """The fixed prompt plus catalog names, so 'ty-c', 'eirbuds' or 'paavar bank' come out spelled as in the catalog."""
    prompt = WHISPER_PROMPT
    for name in product_names or []:
        if len(prompt) + len(name) + 2 > PROMPT_MAX_CHARS:
            break
        prompt += f" {name},"
    return prompt.rstrip(",")


def _speech_text(body: dict) -> str:
    """Whisper text minus segments that are probably not speech (high no_speech_prob and low confidence)."""
    segments = body.get("segments")
    text = (body.get("text") or "").strip()
    if isinstance(segments, list) and segments:
        kept = [str(seg.get("text") or "").strip() for seg in segments
                if not (float(seg.get("no_speech_prob") or 0) > 0.6 and float(seg.get("avg_logprob") or 0) < -0.7)]
        text = " ".join(t for t in kept if t).strip()
    if text.lower().strip(" .!।") in {h.strip(" .!।") for h in _HALLUCINATIONS}:
        return ""
    return text


class GroqError(RuntimeError):
    pass


# A model that hit its free-tier DAILY quota is skipped for a while instead of retried: waiting 30 s
# per attempt in a live call is worse than falling back to rules/templates straight away.
_DAILY = ("per day", "(TPD)", "(RPD)")
_exhausted_until: dict[str, float] = {}
DAILY_COOLDOWN_S = 15 * 60


def _check_quota(model: str | None) -> None:
    if model and _exhausted_until.get(model, 0) > time.monotonic():
        raise GroqError(f"{model}: daily free-tier quota used up, skipping")


def _note_quota(model: str | None, body: str) -> bool:
    if model and any(k in body for k in _DAILY):
        _exhausted_until[model] = time.monotonic() + DAILY_COOLDOWN_S
        log.warning("groq %s hit its daily quota; skipping it for %d min", model, DAILY_COOLDOWN_S // 60)
        return True
    return False


def model_params(model: str) -> dict:
    """gpt-oss models reason before answering; keep that short for a live call."""
    if model.startswith("openai/gpt-oss"):
        return {"reasoning_effort": settings.reasoning_effort, "include_reasoning": False}
    if model.startswith("qwen/"):
        return {"reasoning_effort": "none"}  # no thinking pass: about 1 s faster
    return {}


class GroqClient:
    def __init__(self, api_key: str | None = None, *, transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = 20.0, max_retries: int = 4, base_delay: float = 1.0):
        self.api_key = api_key if api_key is not None else settings.groq_api_key
        self.max_retries = max_retries
        self.base_delay = base_delay
        # Calls pause 5-20 s between turns. httpx drops idle connections after 5 s by default, so every turn
        # paid a fresh TLS handshake to Groq; keep them for a minute instead.
        self.http = httpx.AsyncClient(base_url=BASE_URL, timeout=timeout, transport=transport,
                                      headers={"Authorization": f"Bearer {self.api_key}"},
                                      limits=httpx.Limits(max_keepalive_connections=10, keepalive_expiry=60.0))

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    async def aclose(self) -> None:
        await self.http.aclose()

    def _delay(self, resp: httpx.Response | None, attempt: int) -> float:
        if resp is not None:
            ra = resp.headers.get("retry-after")
            try:
                if ra:
                    return min(float(ra), 30.0)
            except ValueError:
                pass
        return self.base_delay * (2 ** attempt)

    async def warm(self) -> None:
        """Open the connection before the first caller speaks (DNS + TLS), so turn 1 is not the slow one."""
        try:
            await self.http.get("/models", timeout=5.0)
        except httpx.HTTPError as exc:
            log.info("groq warm-up failed: %s", exc)

    async def _post(self, path: str, *, retries: int | None = None, max_delay: float = 30.0,
                    timeout: float | None = None, **kwargs) -> httpx.Response:
        model = (kwargs.get("json") or {}).get("model") or (kwargs.get("data") or {}).get("model")
        _check_quota(model)
        last: Exception | None = None
        retries = self.max_retries if retries is None else retries
        if timeout is not None:
            kwargs["timeout"] = timeout
        for attempt in range(retries + 1):
            resp = None
            try:
                resp = await self.http.post(path, **kwargs)
                if resp.status_code == 429 and _note_quota(model, resp.text):
                    raise GroqError(f"429 daily quota: {resp.text[:200]}")
                if resp.status_code == 429 or resp.status_code >= 500:
                    last = GroqError(f"{resp.status_code}: {resp.text[:200]}")
                else:
                    resp.raise_for_status()
                    return resp
            except httpx.HTTPStatusError as exc:
                raise GroqError(f"{exc.response.status_code}: {exc.response.text[:200]}") from exc
            except httpx.TransportError as exc:
                last = exc
            if attempt < retries:
                delay = min(self._delay(resp, attempt), max_delay)
                log.warning("groq %s retry %d in %.1fs (%s)", path, attempt + 1, delay, last)
                await asyncio.sleep(delay)
        raise GroqError(f"gave up after retries: {last}")

    async def chat_json(self, model: str, messages: list[dict], temperature: float = 0.0, max_tokens: int = 800) -> dict:
        resp = await self._post("/chat/completions", json={
            "model": model, "messages": messages, "temperature": temperature, "max_tokens": max_tokens,
            "response_format": {"type": "json_object"}, **model_params(model),
        })
        content = resp.json()["choices"][0]["message"]["content"]
        try:
            return json.loads(content)
        except json.JSONDecodeError as exc:
            raise GroqError(f"bad JSON from model: {content[:200]}") from exc

    async def chat_text(self, model: str, messages: list[dict], temperature: float = 0.7, max_tokens: int = 600) -> str:
        resp = await self._post("/chat/completions", json={
            "model": model, "messages": messages, "temperature": temperature, "max_tokens": max_tokens,
            **model_params(model),
        })
        return resp.json()["choices"][0]["message"]["content"] or ""

    async def chat_stream(self, model: str, messages: list[dict], temperature: float = 0.6,
                          max_tokens: int = 600) -> AsyncIterator[str]:
        payload = {"model": model, "messages": messages, "temperature": temperature, "max_tokens": max_tokens,
                   "stream": True, **model_params(model)}
        _check_quota(model)
        for attempt in range(self.max_retries + 1):
            async with self.http.stream("POST", "/chat/completions", json=payload) as resp:
                if resp.status_code == 429 or resp.status_code >= 500:
                    await resp.aread()
                    if resp.status_code == 429 and _note_quota(model, resp.text):
                        raise GroqError(f"stream 429 daily quota: {resp.text[:200]}")
                    if attempt < self.max_retries:
                        await asyncio.sleep(self._delay(resp, attempt))
                        continue
                    raise GroqError(f"stream {resp.status_code}")
                if resp.status_code >= 400:
                    await resp.aread()
                    raise GroqError(f"stream {resp.status_code}: {resp.text[:200]}")
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        return
                    try:
                        delta = json.loads(data)["choices"][0]["delta"].get("content")
                    except (json.JSONDecodeError, KeyError, IndexError):
                        continue
                    if delta:
                        yield delta
                return

    async def transcribe(self, wav: bytes, model: str | None = None, prompt: str | None = None) -> tuple[str, str | None]:
        """Live-call STT: one quick retry, then the fallback model (its own free quota), never a 30 s backoff."""
        models = [model] if model else list(dict.fromkeys(m for m in (settings.stt_model, settings.stt_fallback_model) if m))
        last: Exception | None = None
        for name in models:
            try:
                resp = await self._post(
                    "/audio/transcriptions", retries=1, max_delay=0.4, timeout=8.0,
                    files={"file": ("speech.wav", wav, "audio/wav")},
                    data={"model": name, "response_format": "verbose_json", "temperature": "0",
                          "prompt": prompt or WHISPER_PROMPT},
                )
            except (GroqError, httpx.HTTPError) as exc:
                log.warning("stt with %s failed: %s", name, exc)
                last = exc
                continue
            body = resp.json()
            return _speech_text(body), body.get("language")
        raise GroqError(f"all STT models failed: {last}")
