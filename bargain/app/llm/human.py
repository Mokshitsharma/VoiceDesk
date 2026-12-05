"""Fast, human-sounding replies for price moves, without waiting for the reply LLM.

The engine has already decided the action and the price, so these lines only need to sound like a
counter seller in Indore. Several variants per move, picked at random so a call doesn't repeat itself.
Returns None when the turn needs the LLM (an open question, an upset caller).
Hindi words in Devanagari, English words in Latin: the Hinglish mix the shop actually speaks.
"""
from __future__ import annotations

import random
import re

from ..negotiation.engine import Action, Decision
from .templates import field_question, rupees, template_reply

_rng = random.Random()

# Every line opens with a short stock phrase ("अरे sir,"). Its audio is cached at startup, so Riya starts
# speaking the moment the price is decided while the rest of the line is still being synthesised.
OPENERS = {
    "hi": ["अरे sir,", "देखिए sir,", "चलिए sir,", "ठीक है sir,", "बढ़िया sir,", "Done sir,", "माफ़ कीजिए sir,",
           "एक काम कीजिए sir,", "Sir,", "नमस्ते sir,"],
    "en": ["Okay sir,", "Sir,", "Alright sir,", "Done sir,", "Honestly sir,", "Look sir,", "Namaste sir,"],
}

COUNTER_WITH_OFFER = [
    "अरे sir, {o} में तो मेरी cost भी नहीं निकलती। आपके लिए {p} per piece कर देती हूँ, pack करवा दूँ?",
    "देखिए sir, {o} तो कम है, market rate इससे ऊपर चल रहा है। {p} per piece लगा देती हूँ, done करें?",
    "Sir, {o} possible नहीं है। {p} per piece कर देती हूँ, इस rate पर original माल कहीं नहीं मिलेगा।",
]
COUNTER_INSIST = [
    "चलिए sir, आप regular हो इसलिए, {o} तो नहीं, पर {p} per piece कर देती हूँ। अब done कर दीजिए।",
    "देखिए sir, {o} नहीं हो पाएगा, लेकिन आपकी खातिर {p} per piece. बोलिए, done?",
]
COUNTER_BELOW_FLOOR = [
    "अरे sir, {o} में तो नहीं हो पाएगा, इतने में मुझे खुद नहीं मिलता। {p} per piece कर देती हूँ, बोलिए?",
    "Sir, {o} बहुत कम है, नहीं हो पाएगा। {p} per piece लगा देती हूँ, यह सही rate है।",
]
COUNTER_VAGUE = [
    "चलिए sir, आपके लिए {p} per piece कर देती हूँ। अब तो done करें?",
    "ठीक है sir, थोड़ा और कम करके {p} per piece. इससे नीचे मुश्किल है।",
]
ACCEPT_GAVE_IN = [
    "ठीक है sir, आपकी बात रख लेती हूँ, {p} per piece done. Total {t}.",
    "चलिए sir, आपके लिए {p} per piece ही सही, total {t}.",
]
ACCEPT = [
    "Done sir, {p} per piece, total {t}.",
    "बढ़िया sir, {p} per piece पक्का, total {t}.",
]
FINAL = [
    "Sir, सच में {p} per piece last है, इससे नीचे मेरा घाटा है। Book कर दूँ?",
    "देखिए sir, {p} per piece से कम नहीं हो पाएगा, यही best rate है। भेज दूँ?",
]
WALK_AWAY = [
    "माफ़ कीजिए sir, {p} per piece से नीचे नहीं हो पाएगा। सोच लीजिए, जब मन हो call कर लेना।",
    "Sir, {p} से कम में नहीं दे पाऊँगी। Rate पसंद आए तो कभी भी call कीजिए।",
]
HOLD_COMPETITOR = [
    "देखिए sir, online वाला माल अक्सर बिना bill का होता है, हमारा original है GST bill के साथ। {p} per piece सही rate है, कितने piece भेजूँ?",
    "Sir, online rate और wholesale माल में फ़र्क है, यहाँ replacement भी मिलता है। {p} per piece fair है, बोलिए?",
]
HOLD = [
    "Sir, ये already wholesale rate है, {p} per piece में original माल और GST bill। कितने piece लेंगे?",
    "देखिए sir, {p} per piece पहले से कम rate है, same-day dispatch भी है। कितने piece भेजूँ?",
]
UPSELL = [
    "एक काम कीजिए sir, {q} piece ले लीजिए तो {u} per piece लगा दूँगी। बोलिए?",
    "Sir, {q} piece लोगे तो {u} per piece कर दूँगी, ज़्यादा फ़ायदा आपका है।",
]
QUOTE = [
    "देखिए sir, {items} पड़ेगा। बोलिए कितने भेजूँ?",
    "Sir, {items} लगेगा। Order book कर दूँ?",
]

EN = {
    "COUNTER_WITH_OFFER": ["Sir, {o} is too low for me. I can do {p} per piece for you. Shall I pack it?",
                           "Look sir, I can't do {o}, but {p} per piece works. Deal?"],
    "COUNTER_INSIST": ["Okay sir, not {o}, but since you're a regular, {p} per piece. Let's close it."],
    "COUNTER_BELOW_FLOOR": ["Sir, {o} is below what it costs me. Best I can do is {p} per piece."],
    "COUNTER_VAGUE": ["Okay sir, {p} per piece for you. Shall we close it?"],
    "ACCEPT_GAVE_IN": ["Alright sir, {p} per piece it is. Total {t}."],
    "ACCEPT": ["Done sir, {p} per piece, total {t}."],
    "FINAL": ["Honestly sir, {p} per piece is my last price. Shall I book it?"],
    "WALK_AWAY": ["Sir, I can't go below {p} per piece. Call me whenever you're ready."],
    "HOLD_COMPETITOR": ["Look sir, online stock often comes without a bill. Ours is original with a GST bill, {p} per piece is fair."],
    "HOLD": ["Sir, this is already a wholesale rate, {p} per piece with a GST bill. How many pieces?"],
    "UPSELL": ["Sir, take {q} pieces and I'll do {u} per piece."],
    "QUOTE": ["Sir, {items}. How many should I send?"],
}


def split_opener(text: str, lang: str) -> tuple[str | None, str]:
    """'अरे sir, ₹80 में...' -> ('अरे sir,', '₹80 में...') when the line starts with a cached opener."""
    for opener in OPENERS["en" if lang == "en" else "hi"]:
        if text.startswith(opener + " "):
            return opener, text[len(opener):].strip()
    return None, text


def _pick(name: str, lang: str, **kw) -> str:
    options = EN[name] if lang == "en" else globals()[name]
    return _rng.choice(options).format(**kw)


def short_store(store: str) -> str:
    return re.sub(r"\s*\(.*?\)", "", store or "").strip()


def human_reply(decision: Decision, lang: str, *, names: dict[int, str], qtys: dict[int, int], insist: int = 0,
                competitor: bool = False, capture: dict | None = None, agent: str = "Riya",
                store: str = "our shop") -> str | None:
    a = decision.action
    focus = decision.focus if decision.focus in decision.approved else next(iter(decision.approved), None)
    p = decision.approved.get(focus) if focus is not None else None
    o = decision.offer_per_unit
    capture = capture or {}
    ask_next = field_question(capture.get("ask"), lang, capture.get("readback"), capture.get("error"))
    fmt = dict(p=rupees(p), o=rupees(round(o)) if o else "", t=rupees(decision.deal_total))

    if a is Action.GREET:
        if lang == "en":
            return f"Namaste sir, {agent} here from {short_store(store)}. What do you need, and how many pieces?"
        return f"नमस्ते sir, {short_store(store)} से {agent} बोल रही हूँ। बताइए क्या चाहिए और कितने piece?"
    if a is Action.ANSWER:
        if decision.clarify or not decision.approved:
            return template_reply(decision, lang, names=names, qtys=qtys, agent=agent, store=store, capture=capture)
        if decision.reason == "question answered":
            return None  # an open question (delivery, warranty...): let the LLM answer it
        items = ", ".join(
            (f"{names[pid]} {qtys[pid]} piece का {rupees(price)} per piece" if lang != "en"
             else f"{names[pid]} is {rupees(price)} per piece for {qtys[pid]}")
            for pid, price in decision.approved.items())
        text = _pick("QUOTE", lang, items=items)
        if decision.returning:
            last = rupees(decision.returning[0]["last_price"])
            text = (f"पिछली बार आपने {last} में लिया था। " if lang != "en" else f"Last time you took it at {last}. ") + text
        return text
    if p is None and a not in (Action.COLLECT_DETAILS, Action.END):
        return None
    if a is Action.COUNTER:
        if decision.bundle_total is not None:
            return template_reply(decision, lang, names=names, qtys=qtys, capture=capture)
        if o is None:
            return _pick("COUNTER_VAGUE", lang, **fmt)
        if decision.reason.startswith("offer below floor"):
            return _pick("COUNTER_BELOW_FLOOR", lang, **fmt)
        return _pick("COUNTER_INSIST" if insist >= 1 else "COUNTER_WITH_OFFER", lang, **fmt)
    if a is Action.ACCEPT:
        gave_in = o is not None and p is not None and abs(o - p) < 1
        return f"{_pick('ACCEPT_GAVE_IN' if gave_in else 'ACCEPT', lang, **fmt)} {ask_next}".strip()
    if a is Action.FINAL:
        return _pick("FINAL", lang, **fmt)
    if a is Action.WALK_AWAY:
        return _pick("WALK_AWAY", lang, **fmt)
    if a is Action.HOLD:
        return _pick("HOLD_COMPETITOR" if competitor else "HOLD", lang, **fmt)
    if a is Action.UPSELL_TIER and decision.upsell:
        return _pick("UPSELL", lang, q=decision.upsell["qty"], u=rupees(decision.upsell["price"]))
    if a in (Action.COLLECT_DETAILS, Action.END):
        return template_reply(decision, lang, names=names, qtys=qtys, agent=agent, store=store, capture=capture)
    return None
