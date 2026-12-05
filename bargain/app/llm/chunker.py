"""Splits a streamed LLM reply into speakable chunks for sentence-by-sentence TTS."""
from __future__ import annotations

import re

FIRST_CLAUSE_MIN = 28
_UNICODE_FIX = str.maketrans({"\u202f": " ", "\u00a0": " ", "\u2009": " ", "\u2007": " ", "\u2010": "-", "\u2011": "-",
                              "\u2012": "-", "\u2013": "-", "\u2014": ", ", "\u2018": "'", "\u2019": "'"})


def normalize_text(text: str) -> str:
    """LLMs emit narrow no-break spaces and non-breaking hyphens ('BT\u202f5.3', 'Type\u2011C') that break matching."""
    return (text or "").translate(_UNICODE_FIX)
# Sentence end: punctuation followed by space/end, or glued straight onto the next sentence
# ("रहेगा.भाई", "done.We") -- but never inside a decimal like ₹1.5.
_SENT_END = re.compile(r"[.!?।]+(?=\s|$|[A-Zऀ-ॿ])")
_ABBREV = re.compile(r"(?:\b(?:rs|mr|mrs|dr|no|sr|st|approx|pcs|qty)\.)$", re.I)


class SentenceChunker:
    """feed() returns chunks ready for TTS; flush() returns whatever is left.

    The first chunk may end at a comma once it is at least FIRST_CLAUSE_MIN characters
    long, so the first audio starts sooner. After that, chunks end at sentence punctuation.
    """

    def __init__(self, first_clause_min: int = FIRST_CLAUSE_MIN):
        self.buf = ""
        self.first_clause_min = first_clause_min
        self.emitted = 0
        self.sentences = 0

    def feed(self, delta: str) -> list[str]:
        self.buf += delta or ""
        out: list[str] = []
        while True:
            cut = self._find_cut()
            if cut is None:
                break
            chunk, self.buf = self.buf[:cut].strip(), self.buf[cut:].lstrip()
            if chunk:
                out.append(chunk)
                self.emitted += 1
                if re.search(r"[.!?।]$", chunk):
                    self.sentences += 1
        return out

    def _find_cut(self) -> int | None:
        for m in _SENT_END.finditer(self.buf):
            if m.end() >= len(self.buf):
                return None  # might be "Rs." or "1." with more coming; wait for the next char
            if _ABBREV.search(self.buf[: m.end()]):
                continue
            return m.end()
        if self.emitted == 0:
            for m in re.finditer(r"[,،]\s", self.buf):
                if m.start() + 1 >= self.first_clause_min:
                    return m.start() + 1
        return None

    def flush(self) -> list[str]:
        rest, self.buf = self.buf.strip(), ""
        if rest:
            self.emitted += 1
            if re.search(r"[.!?।]$", rest):
                self.sentences += 1
            return [rest]
        return []
