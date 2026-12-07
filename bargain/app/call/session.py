"""One call: STT -> extraction -> engine decision -> streamed reply -> price guard -> TTS.

Transport-agnostic: the WebSocket layer and the red-team simulator both drive it.
Latency marks per turn: stt_ms, decide_ms, llm_first_token_ms, first_audio_ms
(first_audio_ms is measured from the end of the customer's speech).
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Awaitable, Callable

import httpx

from ..catalog import get_vendor, load_catalog
from ..config import settings
from ..customers import (CaptureFlow, find_by_phone, last_deals_for, record_visit, save_deal, upsert_customer)
from ..db import get_session
from ..llm.chunker import SentenceChunker, normalize_text
from ..llm.human import human_reply, split_opener
from ..llm.lang import latinize_english
from ..llm.extract import _TRUST, Catalog, Extraction, extract, fix_qty_as_offer, to_turn_input
from ..llm.groq import GroqClient, GroqError, whisper_prompt
from ..llm.guard import GuardContext, GuardResult, PriceGuard
from ..llm.lang import detect_language
from ..llm.reply import build_messages, catalog_lines, directive, system_prompt
from ..llm.templates import field_question, safe_sentence, template_reply
from ..models import Call, Customer, utcnow
from ..negotiation.engine import Action, Decision, Negotiator, TurnInput
from ..voice.tts import FillerBank, TtsChain

log = logging.getLogger("bargain.session")
MAX_REPLY_CHUNKS = 3      # first clause + up to two sentences
MAX_REPLY_SENTENCES = 2   # spec: 1-2 sentences, ~30 words
MAX_REPLY_WORDS = 40
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_MARKDOWN = re.compile(r"[*_#`~>|]+")
_EMOJI = re.compile("[\U0001F300-\U0001FAFF\U00002700-\U000027BF\U0001F000-\U0001F2FF]")

JsonEmit = Callable[[dict], Awaitable[None]]
AudioEmit = Callable[[bytes, str, int], Awaitable[None]]


async def _noop_json(_msg: dict) -> None:
    return None


async def _noop_audio(_audio: bytes, _mime: str, _turn: int) -> None:
    return None


def clean_text(text: str, limit: int) -> str:
    return _CONTROL.sub(" ", text or "").strip()[:limit]


@dataclass
class TurnResult:
    text: str
    decision: Decision
    guard_triggered: int = 0
    latency: dict = field(default_factory=dict)
    ended: bool = False


class CallSession:
    def __init__(self, *, groq: GroqClient | None, tts: TtsChain | None = None, fillers: FillerBank | None = None,
                 emit: JsonEmit = _noop_json, emit_audio: AudioEmit = _noop_audio, typed_phone: str | None = None,
                 source: str = "web", speak: bool = True, vendor_view: bool = False, clock=time.perf_counter):
        self.id = str(uuid.uuid4())
        self.rec_seq = 0
        self.groq = groq
        self.tts = tts
        self.fillers = fillers
        self.emit = emit
        self.emit_audio = emit_audio
        self.typed_phone = typed_phone
        self.source = source
        self.speak = speak and tts is not None
        self.vendor_view = vendor_view
        self.clock = clock
        self.guard = PriceGuard()
        self.transcript: list[dict] = []
        self.decisions: list[dict] = []
        self.latency: list[dict] = []
        self.lang_counts: dict[str, int] = {}
        self.lang = "hinglish"
        self.turn_no = 0
        self.ended = False
        self.closed = False
        self.deal_saved = False
        self.saw_no_deal = False
        self.customer: dict | None = None
        self.customer_id: int | None = None
        self.visit_recorded = False
        self.retention_tried = False

    # ------------------------------------------------------------ lifecycle --
    async def open(self) -> TurnResult:
        await self.prepare()
        return await self.greet()

    async def prepare(self) -> None:
        """Load catalog, vendor and (by typed phone) the customer; create the call row."""
        with get_session() as db:
            catalog = load_catalog(db)
            vendor = get_vendor(db)
            customer = find_by_phone(db, self.typed_phone) if self.typed_phone else None
            last = last_deals_for(db, customer.id, catalog) if customer else {}
            db.add(Call(id=self.id, customer_id=customer.id if customer else None, source=self.source,
                        started_at=utcnow(), outcome="abandoned"))
            db.commit()
            self.vendor = {"agent_name": vendor.agent_name if vendor else "Riya",
                           "store_name": vendor.store_name if vendor else "our shop",
                           "city": vendor.city if vendor else "", "perks": vendor.perks if vendor else ""}
            if customer:
                self.customer_id = customer.id
                self.customer = self._customer_card(customer)
                self.lang = customer.preferred_language or self.lang
            self.flow = CaptureFlow.for_customer(customer, self.typed_phone)
        self.catalog = Catalog(catalog)
        self.stt_prompt = whisper_prompt([spec.name for spec in catalog.values()])
        self.negotiator = Negotiator(catalog, last)
        self.system = system_prompt(self.vendor, catalog_lines(self.negotiator))
        await self.emit({"type": "ready", "call_id": self.id, "agent_name": self.vendor["agent_name"],
                         "store_name": self.vendor["store_name"], "customer": self.customer})

    async def greet(self) -> TurnResult:
        decision = self.negotiator.start()
        extra = []
        if self.customer:
            extra.append(f"KNOWN CUSTOMER: {self.customer.get('name')} from {self.customer.get('shop_name')}. Greet them by name.")
        t0 = self.clock()
        result = await self._respond(decision, "", self.lang, t0, extra=extra)
        self._record(decision, None, self.lang, {"decide_ms": 0, **result.latency}, result)
        await self._emit_state()
        return result

    @staticmethod
    def _customer_card(c: Customer) -> dict:
        return {"id": c.id, "name": c.name, "shop_name": c.shop_name, "city": c.city, "phone": c.phone,
                "total_calls": c.total_calls, "returning": True}

    # ---------------------------------------------------------------- turns --
    async def filler(self) -> None:
        """Played the moment the customer stops talking, while STT and the LLM work."""
        if self.speak and self.fillers and settings.fillers_enabled:
            clip = await self.fillers.pick(self.lang)
            if clip:
                await self.emit_audio(clip[0], clip[1], -1)

    async def handle_audio(self, wav: bytes) -> TurnResult | None:
        t0 = self.clock()
        filler = asyncio.create_task(self.filler())
        if not (self.groq and self.groq.enabled):
            await filler
            await self.emit({"type": "error", "message": "Speech-to-text needs GROQ_API_KEY. Use the text box."})
            return None
        try:
            text, whisper_lang = await self.groq.transcribe(wav, prompt=getattr(self, "stt_prompt", None))
        except (GroqError, httpx.HTTPError) as exc:
            log.warning("stt failed: %s", exc)
            await self.emit({"type": "error", "message": "Sorry, I could not hear that. Please repeat."})
            return None
        finally:
            await filler
        stt_ms = (self.clock() - t0) * 1000
        if not text.strip():
            return None
        self._record_audio(self.turn_no + 1, "caller", wav, "audio/wav")
        return await self.handle_text(text, whisper_lang=whisper_lang, t0=t0, stt_ms=stt_ms)

    def _record_audio(self, turn: int, role: str, audio: bytes, mime: str) -> None:
        """Keep every spoken clip of the call (caller WAV, Riya MP3) for playback in the admin."""
        if not settings.record_calls or self.source == "sim" or not audio:
            return
        try:
            folder = settings.recordings_dir / self.id
            folder.mkdir(parents=True, exist_ok=True)
            self.rec_seq += 1
            ext = "wav" if "wav" in mime else "mp3"
            (folder / f"{self.rec_seq:04d}-t{turn:03d}-{role}.{ext}").write_bytes(audio)
        except OSError as exc:  # a full disk must not break a live call
            log.warning("could not save recording: %s", exc)

    async def handle_text(self, text: str, whisper_lang: str | None = None, t0: float | None = None,
                          stt_ms: float = 0.0) -> TurnResult:
        t0 = t0 if t0 is not None else self.clock()
        text = clean_text(text, settings.max_text_chars)
        self.turn_no += 1
        lang = detect_language(text, whisper_lang)
        if lang == "en" and len(text.split()) <= 3 and self.turn_no > 1:
            lang = self.lang  # "Imran", "98260 12345", "ok done": too short to switch language
        self.lang = lang
        self.lang_counts[lang] = self.lang_counts.get(lang, 0) + 1
        history = list(self.transcript)
        self.transcript.append({"role": "user", "text": text, "lang": lang, "turn": self.turn_no})
        await self.emit({"type": "user_text", "text": text, "lang": lang, "turn": self.turn_no})

        t_decide = self.clock()
        capture: dict | None = None
        end_after = False
        extra_lines: list[str] = []
        ext: Extraction | None = None

        if self.ended:
            decision = self.negotiator.handle(TurnInput("bye"))
        elif self.turn_no > settings.max_turns_per_call:
            decision = self.negotiator.finish("turn limit reached")
            self.saw_no_deal = True
        elif self.negotiator.phase == "collecting" and not await self._wants_to_bargain(text, history):
            ext = self._ext
            if ext.intent == "bye":
                self._finalize()
                decision = self.negotiator.finish("customer left during details")
            else:
                step = self.flow.update(text, ext.customer_fields)
                if step.ask is None:
                    self._finalize()
                    decision = self.negotiator.finish()
                else:
                    decision = self.negotiator.handle(TurnInput(intent=ext.intent))
                    capture = {"ask": step.ask, "readback": step.readback, "error": step.error}
        else:
            ext = self._ext if self.negotiator.phase == "collecting" else await extract(text, history, self.groq, self.catalog, has_focus=self.negotiator.focus is not None)
            self.negotiator.reopen()
            if _TRUST.search(text):
                ext.objection_type = "trust"
            fix_qty_as_offer(ext, text, self.catalog)
            retain = False
            if ext.objection_type == "trust" and ext.intent in ("bye", "reject", "other") and not self.retention_tried:
                # An angry or suspicious buyer gets one calm attempt to keep them before the call ends.
                self.retention_tried = retain = True
                ext.intent = "question"
            decision = self.negotiator.handle(to_turn_input(ext, self.catalog, self.negotiator.focus,
                                                            set(self.negotiator.items)))
            if retain:
                extra_lines.append("CUSTOMER IS UPSET / DOUBTS THE SHOP: do not argue and do not lower any price. Calmly "
                                   "acknowledge, give one fact (registered wholesale shop in Siyaganj, GST bill on every order, "
                                   "7-day replacement), offer to send the GST number on WhatsApp, then ask one short question "
                                   "to keep talking.")
            if decision.action is Action.ACCEPT:
                step = self.flow.start()
                if step.ask is None:
                    self._finalize()
                    self.negotiator.finish()
                    end_after = True
                else:
                    capture = {"ask": step.ask, "readback": step.readback}
            elif decision.action in (Action.END, Action.WALK_AWAY):
                self.saw_no_deal = True
        if decision.action is Action.END:
            self._finalize()
        decide_ms = (self.clock() - t_decide) * 1000

        try:
            result = await self._respond(decision, text, lang, t0, capture=capture, end_after=end_after, ext=ext,
                                         extra=extra_lines)
        except asyncio.CancelledError:
            lat = {"turn": self.turn_no, "stt_ms": round(stt_ms), "decide_ms": round(decide_ms), "interrupted": True}
            self._record(decision, ext, lang, lat, TurnResult("", decision))
            raise
        if decision.action is Action.END or end_after:
            self.ended = True
            result.ended = True
        lat = {"turn": self.turn_no, "stt_ms": round(stt_ms), "decide_ms": round(decide_ms), **result.latency}
        result.latency = lat
        self._record(decision, ext, lang, lat, result)
        await self._emit_state()
        if result.ended:
            await self.emit({"type": "end", "outcome": self.outcome()})
        return result

    async def _wants_to_bargain(self, text: str, history: list[dict]) -> bool:
        """During the details step: is the buyer back to products or price (not giving a detail)?"""
        self._ext = ext = await extract(text, history, self.groq, self.catalog, has_focus=self.negotiator.focus is not None)
        if self.flow.pending in ("phone", "phone_confirm") and sum(c.isdigit() for c in text) >= 6:
            return False  # a phone number, not a price
        if _TRUST.search(text):
            return True
        named = [p for p in ext.products if p.get("name_spoken")]
        if any(self.catalog.match(p["name_spoken"])[0] is not None for p in named):
            return True
        return ext.intent == "haggle" or (ext.offer_amount is not None and ext.intent != "accept")

    def _record(self, decision: Decision, ext: Extraction | None, lang: str, lat: dict, result: TurnResult) -> None:
        self.latency.append(lat)
        self.decisions.append({
            "turn": self.turn_no,
            "intent": ext.intent if ext else None,
            "offer": ext.offer_amount if ext else None,
            "offer_is_total": ext.offer_is_total if ext else None,
            "products": ext.products if ext else [],
            "objection": ext.objection_type if ext else None,
            "competitor": ext.competitor_mentioned if ext else False,
            "extraction_source": ext.source if ext else None,
            "lang": lang,
            "guard_triggers": result.guard_triggered,
            **decision.to_dict(),
            "latency": lat,
        })

    # -------------------------------------------------------------- replies --
    def _guard_context(self, decision: Decision, lang: str, capture: dict | None) -> GuardContext:
        allowed = self.negotiator.allowed_prices(include_offers=False)
        names: list[str] = []
        named_prices: list[tuple[tuple[str, ...], set[float]]] = []
        for spec in self.negotiator.catalog.values():
            names.append(spec.name)
            names.extend(spec.aliases)
            if spec.id not in self.negotiator.items:
                prices = {t.opening_price for t in spec.all_tiers()} | {spec.selling_price}
                if spec.mrp:
                    prices.add(spec.mrp)
                named_prices.append(((spec.name, *spec.aliases), prices))
        if decision.deal_total:
            allowed.add(decision.deal_total)
        allowed.update(p * it.qty for p, it in ((it.ask, it) for it in self.negotiator.items.values()))
        quantities = {it.qty for it in self.negotiator.items.values()}
        for it in self.negotiator.items.values():
            quantities.update(t.min_qty for t in it.product.all_tiers())
        collecting = decision.action in (Action.COLLECT_DETAILS, Action.ACCEPT) or capture is not None
        focus = decision.focus if decision.focus in decision.approved else next(iter(decision.approved), None)
        safe = safe_sentence(decision.approved.get(focus) if focus is not None else None, lang)
        if capture and capture.get("ask"):
            safe = field_question(capture["ask"], lang, capture.get("readback"), capture.get("error"))
        return GuardContext(approved_min=decision.min_approved, allowed=allowed, quantities=quantities,
                            product_names=names, collecting=collecting, safe_sentence=safe,
                            customer_offers=set(self.negotiator.customer_offers), named_prices=named_prices)

    def _template(self, decision: Decision, lang: str, capture: dict | None) -> str:
        names = {pid: it.product.name for pid, it in self.negotiator.items.items()}
        qtys = {pid: it.qty for pid, it in self.negotiator.items.items()}
        return template_reply(decision, lang, names=names, qtys=qtys, agent=self.vendor["agent_name"],
                              store=self.vendor["store_name"], capture=capture)

    async def _respond(self, decision: Decision, customer_text: str, lang: str, t0: float, *,
                       capture: dict | None = None, end_after: bool = False, ext: Extraction | None = None,
                       extra: list[str] | None = None) -> TurnResult:
        ctx = self._guard_context(decision, lang, capture)
        history = self.transcript[:-1] if customer_text else list(self.transcript)
        marks: dict[str, float] = {}
        spoken: list[str] = []
        triggered = 0
        queue: asyncio.Queue = asyncio.Queue()
        turn = self.turn_no
        fast_text = None
        if settings.reply_mode == "fast" and not extra and self.groq and self.groq.enabled:
            item = self.negotiator.items.get(decision.focus) if decision.focus is not None else None
            fast_text = human_reply(
                decision, lang, names={pid: it.product.name for pid, it in self.negotiator.items.items()},
                qtys={pid: it.qty for pid, it in self.negotiator.items.items()}, insist=item.insist if item else 0,
                competitor=bool(ext and (ext.competitor_mentioned or ext.objection_type == "competitor")),
                capture=capture, agent=self.vendor["agent_name"], store=self.vendor["store_name"])

        async def stream_source():
            if self.groq and self.groq.enabled:
                d = directive(decision, self.negotiator, lang, capture,
                              competitor=bool(ext and ext.competitor_mentioned),
                              objection=ext.objection_type if ext else None, end_after=end_after)
                if extra:
                    d += "\n" + "\n".join(extra)
                msgs = build_messages(self.system, history[-10:], customer_text, d)
                async for delta in self.groq.chat_stream(settings.reply_model, msgs):
                    yield delta
            else:
                yield self._template(decision, lang, capture)

        pending: list[asyncio.Task] = []

        async def handle_chunk(chunk: str, checked: bool = False) -> None:
            nonlocal triggered
            chunk = latinize_english(normalize_text(_EMOJI.sub("", _MARKDOWN.sub("", chunk)))).strip()
            if not chunk:
                return
            # A fast line is guarded whole before it is split, so a clause quoting the buyer's offer is not
            # judged without the counter price that follows it.
            res = GuardResult(chunk, False, [], chunk) if checked else self.guard.check(chunk, ctx)
            if res.triggered:
                triggered += 1
            spoken.append(res.text)
            await self.emit({"type": "agent_text", "text": res.text, "guarded": res.triggered, "turn": turn})
            # Start speech synthesis now, in parallel with the next sentence; the consumer plays them in order.
            task = asyncio.create_task(self.tts.synth(res.text, lang)) if self.speak and self.tts else None
            if task is not None:
                pending.append(task)
            await queue.put((res.text, task))

        async def producer() -> None:
            if fast_text:
                # The engine already chose the price, so there is no LLM to wait for. The opener ("अरे sir,") is a
                # cached clip that plays at once; the clauses after it are synthesised in parallel meanwhile.
                try:
                    marks.setdefault("llm_first_token", self.clock())
                    whole = self.guard.check(latinize_english(normalize_text(fast_text)), ctx)
                    if whole.triggered:
                        await handle_chunk(fast_text)  # re-checked per chunk: logs the trigger, speaks the safe line
                    else:
                        opener, rest = split_opener(fast_text, lang)
                        if opener:
                            await handle_chunk(opener, checked=True)
                        chunker = SentenceChunker(first_clause_min=12)
                        for chunk in chunker.feed(rest) + chunker.flush():
                            await handle_chunk(chunk, checked=True)
                finally:
                    await queue.put(None)
                return
            # A short first clause gets to the speaker sooner.
            chunker = SentenceChunker()
            try:
                try:
                    def full() -> bool:
                        words = sum(len(x.split()) for x in spoken)
                        sentences = sum(1 for x in spoken if re.search(r"[.!?।]$", x))
                        return (len(spoken) >= MAX_REPLY_CHUNKS or sentences >= MAX_REPLY_SENTENCES
                                or words >= MAX_REPLY_WORDS)

                    async for delta in stream_source():
                        marks.setdefault("llm_first_token", self.clock())
                        for chunk in chunker.feed(delta):
                            if not full() or not spoken:
                                await handle_chunk(chunk)
                        if full():
                            break
                    if not full():
                        for chunk in chunker.flush():
                            await handle_chunk(chunk)
                except (GroqError, httpx.HTTPError) as exc:
                    log.warning("reply LLM failed, using template: %s", exc)
                    if not spoken:
                        fallback = SentenceChunker(first_clause_min=10_000)
                        for chunk in fallback.feed(self._template(decision, lang, capture)) + fallback.flush():
                            await handle_chunk(chunk)
                if not spoken:
                    await handle_chunk(self._template(decision, lang, capture))
            finally:
                await queue.put(None)

        async def consumer() -> None:
            while (entry := await queue.get()) is not None:
                sentence, task = entry
                if task is not None:
                    audio, mime = await task
                    if audio:
                        marks.setdefault("first_audio", self.clock())
                        await self.emit_audio(audio, mime, turn)
                        self._record_audio(turn, "agent", audio, mime)
                else:
                    marks.setdefault("first_audio", self.clock())

        interrupted = False
        try:
            await asyncio.gather(producer(), consumer())
        except asyncio.CancelledError:
            interrupted = True  # barge-in: the customer started talking over the agent
            raise
        finally:
            for task in pending:
                task.cancel()
            text = " ".join(spoken)
            if text:
                self.transcript.append({"role": "agent", "text": text, "lang": lang, "turn": turn,
                                        "interrupted": interrupted})
        latency = {
            "llm_first_token_ms": round((marks["llm_first_token"] - t0) * 1000) if "llm_first_token" in marks else None,
            "first_audio_ms": round((marks["first_audio"] - t0) * 1000) if "first_audio" in marks else None,
        }
        return TurnResult(text=" ".join(spoken), decision=decision, guard_triggered=triggered, latency=latency)

    # ------------------------------------------------------------ persistence --
    def _finalize(self) -> None:
        """Save accepted deal items and (with consent) the customer. Safe to call more than once."""
        if self.deal_saved or self.negotiator.deal_total() is None:
            return
        with get_session() as db:
            customer = upsert_customer(db, self.flow, self.lang)
            if customer is not None:
                self.customer_id = customer.id
                self.customer = self._customer_card(customer)
                if not self.visit_recorded:
                    record_visit(db, customer)
                    self.visit_recorded = True
            elif self.customer_id and not self.flow.known_consent:
                self.customer_id = None  # typed phone matched nobody with consent: keep the deal anonymous
            save_deal(db, self.id, self.customer_id, self.negotiator)
            call = db.get(Call, self.id)
            if call:
                call.customer_id = self.customer_id
            db.commit()
        self.deal_saved = True

    def outcome(self) -> str:
        if self.negotiator.deal_total() is not None:
            return "deal"
        if self.saw_no_deal or self.ended:
            return "no_deal"
        return "abandoned"

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        if not hasattr(self, "negotiator"):
            return
        self._finalize()
        with get_session() as db:
            call = db.get(Call, self.id)
            if call is None:
                return
            if self.customer_id and not self.visit_recorded:
                cust = db.get(Customer, self.customer_id)
                if cust:
                    record_visit(db, cust)
                self.visit_recorded = True
            call.ended_at = utcnow()
            call.outcome = self.outcome()
            call.customer_id = self.customer_id
            call.transcript = self.transcript
            call.decisions = self.decisions
            call.latency = self.latency
            call.language_mix = self.lang_counts
            call.guard_triggers = len(self.guard.triggers)
            db.commit()

    async def set_vendor_view(self, on: bool) -> None:
        self.vendor_view = bool(on)
        await self._emit_state()

    async def _emit_state(self) -> None:
        await self.emit({
            "type": "state",
            "snapshot": self.negotiator.snapshot(self.vendor_view),
            "customer": self.customer,
            "latency": self.latency[-1] if self.latency else None,
            "guard_triggers": len(self.guard.triggers),
            "capture": self.flow.pending if self.negotiator.phase == "collecting" else None,
        })
