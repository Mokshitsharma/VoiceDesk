"""Per-turn language detection: en, hi or hinglish."""
from __future__ import annotations

import re

from ..config import settings

_DEVANAGARI = re.compile(r"[ऀ-ॿ]")
_ARABIC = re.compile(r"[؀-ۿ]")  # Whisper sometimes writes Hindi speech in Urdu script
_LATIN_WORD = re.compile(r"[A-Za-z]{2,}")
HINGLISH_WORDS = {
    "bhai", "bhaiya", "kya", "hai", "hain", "ho", "karo", "kar", "kam", "thoda", "nahi", "nahin", "haan", "han",
    "kitna", "kitne", "kitni", "chahiye", "dedo", "lo", "le", "lena", "dena", "wala", "wali", "paise", "rupaye",
    "rupay", "accha", "acha", "theek", "thik", "mein", "mujhe", "aap", "aapka", "hum", "humko", "ka", "ki", "ke",
    "pe", "par", "toh", "to", "bhi", "sahi", "rate", "daam", "sasta", "mehenga", "mehnga", "zyada", "jyada",
    "piece", "peace", "pcs", "boliye", "bolo", "batao", "bataiye", "chalega", "chalo", "yaar", "sirji", "ji",
    "laga", "lagao", "rakho", "dijiye", "milega", "kaise", "kab", "kahan", "ab", "aur", "phir", "final", "sau",
    "hazaar", "lakh", "matlab", "bas", "abhi", "kal", "wahi",
}
_STRONG = {"bhai", "kya", "hai", "karo", "thoda", "nahi", "chahiye", "kitna", "dedo", "accha", "theek", "mein",
           "chalega", "milega", "dijiye", "batao", "bhaiya", "rupaye", "sasta"}


def detect_language(text: str, whisper_lang: str | None = None) -> str:
    text = text or ""
    if _DEVANAGARI.search(text) or _ARABIC.search(text):
        latin = _LATIN_WORD.findall(text)
        return "hinglish" if len(latin) >= 2 else "hi"
    words = [w.lower() for w in re.findall(r"[A-Za-z']+", text)]
    hits = [w for w in words if w in HINGLISH_WORDS]
    strong = [w for w in hits if w in _STRONG]
    if strong or (words and len(hits) >= max(2, len(words) * 0.25)):
        return "hinglish"
    if whisper_lang and whisper_lang.lower() in ("hi", "hindi", "ur", "urdu"):
        return "hinglish"
    return "en"


def voice_for(lang: str) -> str:
    return settings.voice_hi if lang in ("hi", "hinglish") else settings.voice_en


LANGUAGE_RULES = {
    "en": "Reply in simple Indian English.",
    # A Hindi caller gets the same everyday Hindi-English mix a shopkeeper speaks, not textbook Hindi.
    "hi": ("Reply in everyday spoken Hinglish, the Hindi-English mix an Indore shopkeeper uses, NOT pure or formal Hindi. "
           "Write Hindi words in Devanagari and English words (sir, rate, piece, order, final, confirm, pack, bill, GST, "
           "product names) in Latin letters. Example: 'देखिए sir, best rate ₹285 per piece है, order confirm करूँ?'"),
    "hinglish": ("Reply in natural spoken Hinglish the way an Indore shopkeeper talks on the phone. Write Hindi words in Devanagari "
                 "and English words (sir, rate, piece, charger, cable, order, GST, final, ok) in Latin letters, never English words in "
                 "Devanagari. Example: 'अरे sir, 20W charger ₹285 per piece में दे दूँगी, बोलिए कितने piece भेजूँ?'"),
}


# English words the model sometimes writes in Devanagari. Put back in Latin so the text reads as Hinglish
# and the Hindi voice still says them the English way.
_LATIN_FOR = {
    "ऑर्डर": "order", "आर्डर": "order", "कन्फर्म": "confirm", "कन्फ़र्म": "confirm", "प्रोडक्ट": "product",
    "रेट": "rate", "पीस": "piece", "फाइनल": "final", "फ़ाइनल": "final", "बिल": "bill", "स्टॉक": "stock",
    "ओरिजिनल": "original", "डिस्पैच": "dispatch", "डिलीवरी": "delivery", "क्वालिटी": "quality",
    "मार्जिन": "margin", "रिप्लेसमेंट": "replacement", "जीएसटी": "GST", "ऑनलाइन": "online",
    "अमेज़न": "Amazon", "अमेजन": "Amazon", "फ्लिपकार्ट": "Flipkart", "पैक": "pack", "बुक": "book",
    "ओके": "ok", "सर": "sir", "टोटल": "total", "डिस्काउंट": "discount", "कस्टमर": "customer",
    "चार्जर": "charger", "केबल": "cable", "नंबर": "number", "व्हाट्सऐप": "WhatsApp", "व्हाट्सएप": "WhatsApp",
    "बिज़नेस": "business", "बिजनेस": "business", "मार्केट": "market", "बल्क": "bulk", "डील": "deal",
    "पेमेंट": "payment", "कैश": "cash", "शॉप": "shop", "ब्रांड": "brand", "वारंटी": "warranty",
}
_LATIN_RE = re.compile(r"(?<![ऀ-ॿ])(" + "|".join(sorted(map(re.escape, _LATIN_FOR), key=len, reverse=True))
                       + r")(?![ऀ-ॿ])")


def latinize_english(text: str) -> str:
    return _LATIN_RE.sub(lambda m: _LATIN_FOR[m.group(1)], text or "")
