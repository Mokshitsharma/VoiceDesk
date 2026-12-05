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
    "hi": "Reply in Hindi. Write Hindi words in Devanagari and any English words (product names, 'GST', 'piece') in Latin letters.",
    "hinglish": ("Reply in natural spoken Hinglish the way an Indore shopkeeper talks on the phone. Write Hindi words in Devanagari "
                 "and English words (sir, rate, piece, charger, cable, order, GST, final, ok) in Latin letters, never English words in "
                 "Devanagari. Example: 'अरे sir, 20W charger ₹285 per piece में दे दूँगी, बोलिए कितने piece भेजूँ?'"),
}
