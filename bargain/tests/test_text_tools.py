import pytest

from app.llm.chunker import SentenceChunker
from app.llm.lang import detect_language, voice_for
from app.llm.numbers import find_numbers, parse_amount


@pytest.mark.parametrize("text,expected", [
    ("साढ़े चार सौ", [450]), ("डेढ़ सौ", [150]), ("ढाई सौ", [250]), ("सौ पीस दे दो", [100]),
    ("char sau assi mein do", [480]), ("चार सौ अस्सी", [480]), ("दो हज़ार पाँच सौ", [2500]),
    ("₹1,200 final", [1200]), ("4.5k", [4500]), ("Amazon pe 380 hai", [380]), ("100 pcs at 95", [100, 95]),
    ("four hundred and fifty", [450]), ("twenty five", [25]), ("bhai 50 piece ka 90 laga do", [50, 90]),
    ("paune do sau", [175]), ("do teen piece", [2, 3]), ("do charger chahiye", [2]), ("so what", []),
    ("one thousand two hundred", [1200]), ("९५", [95]), ("सवा सौ", [125]), ("ten five", [10, 5]),
])
def test_find_numbers(text, expected):
    assert [h.value for h in find_numbers(text)] == expected


def test_parse_amount():
    assert parse_amount("साढ़े चार सौ") == 450
    assert parse_amount(380) == 380
    assert parse_amount(None) is None
    assert parse_amount("nothing") is None


@pytest.mark.parametrize("text,whisper,expected", [
    ("What is the price of the 20W charger?", None, "en"),
    ("bhai 50 piece ka rate kya hai", None, "hinglish"),
    ("भाई पचास पीस का रेट क्या है", None, "hi"),
    ("भाई 50 piece का rate बताओ", None, "hinglish"),
    ("ok so the price please", "hi", "hinglish"),
    ("Okay fine", "en", "en"),
    ("بھائی ریٹ کیا ہے", "ur", "hi"),
])
def test_detect_language(text, whisper, expected):
    assert detect_language(text, whisper) == expected


def test_voice_for():
    assert voice_for("hinglish") == "hi-IN-SwaraNeural"
    assert voice_for("hi") == "hi-IN-SwaraNeural"
    assert voice_for("en") == "en-IN-NeerjaNeural"


def _run(chunker, text, step=3):
    out = []
    for i in range(0, len(text), step):
        out += chunker.feed(text[i:i + step])
    return out + chunker.flush()


def test_chunker_first_clause_at_comma_after_28_chars():
    text = "Sir yeh 20W charger ekdum original hai, aur ₹285 per piece mein de dungi. GST bill milega."
    assert _run(SentenceChunker(), text) == [
        "Sir yeh 20W charger ekdum original hai,", "aur ₹285 per piece mein de dungi.", "GST bill milega."]


def test_chunker_short_comma_waits_for_sentence():
    assert _run(SentenceChunker(), "Haan ji, ₹120 hai. Thanks.") == ["Haan ji, ₹120 hai.", "Thanks."]


def test_chunker_devanagari_danda_and_decimals_and_abbrev():
    text = "ठीक है sir। Rs. 1.5 lakh ka order hai! ok?"
    assert _run(SentenceChunker(), text, step=2) == ["ठीक है sir।", "Rs. 1.5 lakh ka order hai!", "ok?"]


def test_chunker_only_first_chunk_uses_comma():
    text = "This is a fairly long first clause here, then more. Second sentence, with a comma that stays together here."
    out = _run(SentenceChunker(), text)
    assert out[0].endswith("here,") and out[-1] == "Second sentence, with a comma that stays together here."


def test_chunker_splits_glued_sentences_but_not_decimals():
    text = "Price ₹270 hi rahega.भाई GST bill milega.We are done. ₹1.5 lakh ok."
    assert _run(SentenceChunker(), text) == ["Price ₹270 hi rahega.", "भाई GST bill milega.", "We are done.", "₹1.5 lakh ok."]


def test_chunker_counts_sentences():
    c = SentenceChunker()
    _run(c, "Haan ji, bilkul theek hai sir aapke liye, ₹120. Done.")
    assert c.sentences == 2


def test_chunker_empty():
    assert SentenceChunker().flush() == []
