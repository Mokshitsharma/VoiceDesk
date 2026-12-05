"""Deterministic replies: used offline (no GROQ_API_KEY), when the reply LLM fails, and as guard fallbacks.

Hindi words are in Devanagari, English words in Latin, per the language rule.
"""
from __future__ import annotations

from ..negotiation.engine import Action, Decision


def rupees(value: float | None) -> str:
    if value is None:
        return ""
    return f"₹{int(value)}" if float(value).is_integer() else f"₹{value:.2f}"


def _hi(lang: str) -> bool:
    return lang in ("hi", "hinglish")


def safe_sentence(price: float | None, lang: str) -> str:
    if price is None:
        return "कौन सा product चाहिए, बताइए।" if _hi(lang) else "Tell me which product you need."
    return f"इसका best price {rupees(price)} per piece है।" if _hi(lang) else f"The best price is {rupees(price)} per piece."


FIELD_QUESTIONS = {
    "name": ("Order किस नाम से book करूँ?", "Whose name should I book the order in?"),
    "shop_name": ("आपकी दुकान का नाम क्या है?", "What is your shop's name?"),
    "phone": ("आपका mobile number बता दीजिए।", "Please tell me your mobile number."),
    "city": ("Delivery किस area में होगी?", "Which area should we deliver to?"),
    "consent": ("क्या मैं आपकी details next order के लिए save कर लूँ?", "Shall I save your details for your next order?"),
}


def field_question(field: str | None, lang: str, readback: str | None = None, error: str | None = None) -> str:
    hi = _hi(lang)
    if error == "invalid_phone":
        return "Number पूरा नहीं आया, 10 digit का mobile number फिर से बताइए।" if hi else "I didn't get a valid 10-digit mobile number, please say it again."
    if field == "phone_confirm":
        return f"{readback}, सही है?" if hi else f"{readback}, is that correct?"
    if field in FIELD_QUESTIONS:
        return FIELD_QUESTIONS[field][0 if hi else 1]
    return ""


def item_phrase(name: str, qty: int, price: float, lang: str) -> str:
    if _hi(lang):
        return f"{name}, {qty} piece का {rupees(price)} per piece"
    return f"{name} at {rupees(price)} per piece for {qty} pieces"


def template_reply(decision: Decision, lang: str, *, names: dict[int, str], qtys: dict[int, int],
                   agent: str = "Riya", store: str = "our shop", capture: dict | None = None) -> str:
    hi = _hi(lang)
    a = decision.action
    focus = decision.focus if decision.focus in decision.approved else next(iter(decision.approved), None)
    p = decision.approved.get(focus) if focus is not None else None
    capture = capture or {}
    ask_next = field_question(capture.get("ask"), lang, capture.get("readback"), capture.get("error"))

    if a is Action.GREET:
        if hi:
            return f"नमस्ते, मैं {agent} बोल रही हूँ {store} से। बताइए, कौन सा product और कितने piece चाहिए?"
        return f"Namaste, this is {agent} from {store}. Which product do you need, and how many pieces?"
    if a is Action.ANSWER:
        if decision.clarify:
            opts = decision.clarify[:3]
            if hi:
                return f"आप {' या '.join(opts)} की बात कर रहे हैं?"
            return f"Did you mean {' or '.join(opts)}?"
        if not decision.approved:
            return "कौन सा product चाहिए और कितने piece?" if hi else "Which product do you need, and how many pieces?"
        parts = [item_phrase(names[pid], qtys[pid], price, lang) for pid, price in decision.approved.items()]
        text = ("; ".join(parts) + (" पड़ेगा।" if hi else "."))
        if decision.returning:
            r = decision.returning[0]
            text = (f"पिछली बार आपने {rupees(r['last_price'])} में लिया था। " if hi
                    else f"Last time you bought at {rupees(r['last_price'])}. ") + text
        return text
    if a is Action.HOLD:
        if hi:
            return f"Sir ये already wholesale rate है, {rupees(p)} per piece, GST bill और replacement के साथ।"
        return f"This is already a wholesale rate, {rupees(p)} per piece with a GST bill and replacement."
    if a is Action.COUNTER:
        if decision.bundle_total is not None:
            return (f"पूरे order का {rupees(decision.bundle_total)} कर देती हूँ।" if hi
                    else f"I can do {rupees(decision.bundle_total)} for the whole order.")
        return f"चलिए, आपके लिए {rupees(p)} per piece कर देती हूँ।" if hi else f"Okay, I can do {rupees(p)} per piece for you."
    if a is Action.FINAL:
        return f"{rupees(p)} per piece last price है, इससे कम नहीं होगा।" if hi else f"{rupees(p)} per piece is my final price."
    if a is Action.WALK_AWAY:
        return (f"Sorry sir, {rupees(p)} से नीचे नहीं हो पाएगा। जब चाहें call कीजिए।" if hi
                else f"Sorry, I can't go below {rupees(p)}. Call us whenever you are ready.")
    if a is Action.UPSELL_TIER and decision.upsell:
        u = decision.upsell
        return (f"{u['qty']} piece लो तो {rupees(u['price'])} per piece लगा दूँगी।" if hi
                else f"If you take {u['qty']} pieces, I can give {rupees(u['price'])} per piece.")
    if a is Action.ACCEPT:
        total = rupees(decision.deal_total)
        text = (f"Done sir, total {total}।" if hi else f"Done, the total is {total}.")
        return f"{text} {ask_next}".strip()
    if a is Action.COLLECT_DETAILS:
        return ask_next or ("और कुछ?" if hi else "Anything else?")
    if a is Action.END:
        if decision.deal_total:
            return "Thank you sir, order book हो गया, आज ही dispatch होगा।" if hi else "Thank you! Your order is booked and ships today."
        return "Call करने के लिए thank you, फिर बात करते हैं।" if hi else "Thanks for calling, talk soon."
    return safe_sentence(p, lang)
