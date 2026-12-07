"""Number parsing for English, Hindi (Devanagari) and romanised Hindi.

"साढ़े चार सौ" -> 450, "डेढ़ सौ" -> 150, "सौ पीस" -> 100, "char sau assi" -> 480, "₹1,200" -> 1200, "4.5k" -> 4500.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

_DEV_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")

_UNITS: dict[str, float] = {
    # English
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
    "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
    "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50,
    "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
    # Devanagari
    "एक": 1, "दो": 2, "तीन": 3, "चार": 4, "पांच": 5, "पाँच": 5, "छह": 6, "छः": 6, "छे": 6, "सात": 7, "आठ": 8, "नौ": 9,
    "दस": 10, "ग्यारह": 11, "बारह": 12, "तेरह": 13, "चौदह": 14, "पंद्रह": 15, "सोलह": 16, "सत्रह": 17, "अठारह": 18,
    "उन्नीस": 19, "बीस": 20, "पच्चीस": 25, "तीस": 30, "पैंतीस": 35, "चालीस": 40, "पैंतालीस": 45, "पचास": 50,
    "पचपन": 55, "साठ": 60, "पैंसठ": 65, "सत्तर": 70, "पचहत्तर": 75, "अस्सी": 80, "पचासी": 85, "नब्बे": 90,
    "पंचानवे": 95, "निन्यानवे": 99,
    # Romanised Hindi
    "ek": 1, "do": 2, "teen": 3, "char": 4, "chaar": 4, "paanch": 5, "panch": 5, "chhe": 6, "chhah": 6, "saat": 7,
    "aath": 8, "nau": 9, "das": 10, "gyarah": 11, "barah": 12, "pandrah": 15, "bees": 20, "pachees": 25,
    "pachchis": 25, "tees": 30, "paintees": 35, "chalis": 40, "chaalis": 40, "paintalis": 45, "pachas": 50,
    "pachaas": 50, "pachpan": 55, "saath": 60, "painsath": 65, "sattar": 70, "pachattar": 75, "assi": 80,
    "pachasi": 85, "nabbe": 90, "pachanve": 95,
}
# "do"/"दो" is also the verb "give"; "ek" etc. are safe.
_VERB_LIKE = {"do", "दो"}
_VERB_BEFORE = {"de", "दे", "laga", "लगा", "kar", "कर", "bata", "बता", "bhej", "भेज", "rakh", "रख", "chhod", "छोड़",
                "dila", "दिला", "kara", "करा", "lagado", "lagwa", "nikal", "निकाल", "pack", "bhijwa", "dikha", "दिखा"}


def _is_last(text: str, end: int) -> bool:
    return not re.search(r"[\wऀ-ॿ]", text[end:])
_MULTS: dict[str, float] = {
    "hundred": 100, "thousand": 1000, "lakh": 100000, "lac": 100000, "k": 1000,
    "सौ": 100, "हज़ार": 1000, "हजार": 1000, "लाख": 100000,
    "sau": 100, "so": 100, "hazaar": 1000, "hazar": 1000, "hajar": 1000,
}
# Fraction words that modify the following number: साढ़े 4 = 4.5, सवा 4 = 4.25, पौने 4 = 3.75
_FRAC_ADD = {"साढ़े": 0.5, "साढे": 0.5, "sadhe": 0.5, "saadhe": 0.5, "saade": 0.5, "सवा": 0.25, "sawa": 0.25, "sava": 0.25,
             "पौने": -0.25, "paune": -0.25}
# Fraction words that are a number on their own: डेढ़ = 1.5, ढाई = 2.5
_FRAC_ALONE = {"डेढ़": 1.5, "डेढ": 1.5, "dedh": 1.5, "derh": 1.5, "ढाई": 2.5, "dhai": 2.5, "dhaai": 2.5}

_TOKEN = re.compile(r"₹?\d[\d,]*(?:\.\d+)?k?|[\wऀ-ॿ]+(?:[ऀ-ॿ]*)")


@dataclass
class NumberHit:
    value: float
    start: int
    end: int
    from_words: bool


def _digit_value(tok: str) -> float | None:
    t = tok.lstrip("₹").replace(",", "")
    mult = 1.0
    if t.lower().endswith("k"):
        mult, t = 1000.0, t[:-1]
    try:
        return float(t) * mult
    except ValueError:
        return None


def find_numbers(text: str) -> list[NumberHit]:
    """All numbers in the text, digits and words, with character spans."""
    text = (text or "").translate(_DEV_DIGITS)
    hits: list[NumberHit] = []
    total = 0.0
    current: float | None = None
    frac = 0.0
    start = end = -1
    words = False

    def flush():
        nonlocal total, current, frac, start, words
        if start >= 0 and (current is not None or total):
            hits.append(NumberHit(total + (current or 0.0), start, end, words))
        total, current, frac, start, words = 0.0, None, 0.0, -1, False

    prev_low = ""
    for m in _TOKEN.finditer(text):
        tok = m.group(0)
        low = tok.lower()
        before, prev_low = prev_low, low
        if tok[0].isdigit() or tok[0] == "₹":
            value = _digit_value(tok)
            if value is None:
                flush()
                continue
            if current is not None or total:
                flush()
            start = m.start() if start < 0 else start
            if frac and value >= 100 and value % 100 == 0:
                # Whisper writes "साढ़े तीन सौ" as "साढ़े 300": the fraction is of the leading hundred or thousand.
                unit = 1000.0 if value >= 1000 and value % 1000 == 0 else 100.0
                value += frac * unit
            elif frac:
                value += frac
            current, end = value, m.end()
            frac = 0.0
            continue
        if low in _FRAC_ADD:
            if current is not None:
                flush()
            start = m.start() if start < 0 else start
            frac, words = _FRAC_ADD[low], True
            continue
        if low in _FRAC_ALONE:
            if current is not None:
                flush()
            start = m.start() if start < 0 else start
            current, end, words = _FRAC_ALONE[low], m.end(), True
            continue
        if low in _UNITS:
            if low in _VERB_LIKE and (before in _VERB_BEFORE or _is_last(text, m.end())):
                flush()  # "de do", "laga do": the verb, not the number 2
                continue
            if current is not None and current >= 20 and _UNITS[low] < 10 and current % 10 == 0:
                current += _UNITS[low]  # "twenty five"
            else:
                if current is not None:
                    flush()  # two bare unit words in a row ("do teen") are two numbers
                start = m.start() if start < 0 else start
                current = _UNITS[low] + frac
                frac = 0.0
            end, words = m.end(), True
            continue
        if low in _MULTS and (start >= 0 or low not in ("so", "k")):
            mult = _MULTS[low]
            if start < 0:
                start = m.start()
            base = current if current is not None else (1.0 + frac if frac else 1.0)
            if total and total < mult and current is None:
                total *= mult
            else:
                total += base * mult
            current, frac, end, words = None, 0.0, m.end(), True
            continue
        if low in ("and", "aur", "और") and start >= 0:
            continue
        flush()
    flush()
    return hits


def parse_amount(text: str | None) -> float | None:
    """First number in the text, or None."""
    if text is None:
        return None
    if isinstance(text, (int, float)):
        return float(text)
    hits = find_numbers(str(text))
    return hits[0].value if hits else None
