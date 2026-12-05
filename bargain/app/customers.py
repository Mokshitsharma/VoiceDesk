"""Customer identification, the post-deal details flow, consent-gated storage and PII removal."""
from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass, field

from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session

from .models import Call, Customer, DealItem, utcnow
from .negotiation.engine import Negotiator
from .negotiation.pricing import ProductSpec, tier_for

# ---------------------------------------------------------------- phone ----
_DIGIT_WORDS = {
    "zero": "0", "oh": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5",
    "six": "6", "seven": "7", "eight": "8", "nine": "9",
    "शून्य": "0", "ज़ीरो": "0", "जीरो": "0", "एक": "1", "दो": "2", "तीन": "3", "चार": "4", "पांच": "5", "पाँच": "5",
    "छह": "6", "छः": "6", "सात": "7", "आठ": "8", "नौ": "9",
    "ek": "1", "do": "2", "teen": "3", "char": "4", "paanch": "5", "panch": "5", "chhe": "6", "saat": "7",
    "aath": "8", "nau": "9",
}
_MULTIPLIERS = {"double": 2, "triple": 3, "डबल": 2, "ट्रिपल": 3}
_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


def spoken_digits(text: str) -> str:
    """'nine eight double two 6...' -> '98226...'. Keeps digits already present."""
    text = (text or "").translate(_DEVANAGARI_DIGITS)
    out: list[str] = []
    repeat = 1
    for token in re.findall(r"[\wऀ-ॿ]+", text.lower()):
        if token in _MULTIPLIERS:
            repeat = _MULTIPLIERS[token]
            continue
        digits = token if token.isdigit() else _DIGIT_WORDS.get(token, "")
        if digits:
            out.append(digits[0] * repeat + digits[1:] if repeat > 1 else digits)
        repeat = 1
    return "".join(out)


def normalize_phone(raw: str | None) -> str | None:
    """Return +91XXXXXXXXXX for a valid Indian mobile number, else None."""
    if not raw:
        return None
    digits = re.sub(r"\D", "", raw.translate(_DEVANAGARI_DIGITS))
    if len(digits) < 10:
        digits = spoken_digits(raw)
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) != 10 or digits[0] not in "6789":
        return None
    return "+91" + digits


def phone_readback(phone: str) -> str:
    """+919826012345 -> '98-260-12345' (easy to confirm aloud)."""
    d = phone[-10:]
    return f"{d[:2]}-{d[2:5]}-{d[5:]}"


# ------------------------------------------------------------- yes / no ----
_YES = {"haan", "han", "ha", "haa", "ji", "jee", "sahi", "theek", "thik", "ok", "okay", "yes", "yeah", "yep", "bilkul",
        "correct", "right", "sure", "kar", "karo", "kariye", "हाँ", "हां", "हा", "जी", "सही", "ठीक", "बिल्कुल", "करो", "कर", "ओके"}
_NO = {"nahi", "nahin", "nai", "na", "no", "nope", "galat", "wrong", "mat", "नहीं", "नही", "ना", "गलत", "मत"}


def yes_no(text: str) -> bool | None:
    tokens = re.findall(r"[\wऀ-ॿ]+", (text or "").lower())
    if any(t in _NO for t in tokens):
        return False
    if any(t in _YES for t in tokens):
        return True
    return None


# ------------------------------------------------------- capture flow ----
FIELDS = ("name", "shop_name", "phone", "city")


@dataclass
class CaptureStep:
    ask: str | None  # name | shop_name | phone | phone_confirm | city | consent | None (done)
    readback: str | None = None
    error: str | None = None


@dataclass
class CaptureFlow:
    """Collects ONE missing field per turn after a deal, confirms the phone, then asks for consent once."""

    data: dict = field(default_factory=dict)
    phone_confirmed: bool = False
    consent: bool | None = None
    known_consent: bool = False
    pending: str | None = None

    @classmethod
    def for_customer(cls, customer: Customer | None, typed_phone: str | None = None) -> "CaptureFlow":
        flow = cls()
        if customer is not None:
            flow.data = {k: getattr(customer, k) for k in FIELDS if getattr(customer, k)}
            flow.phone_confirmed = bool(customer.phone)
            flow.known_consent = bool(customer.consent_saved)
            if flow.known_consent:
                flow.consent = True
        elif typed_phone:
            phone = normalize_phone(typed_phone)
            if phone:
                flow.data["phone"] = phone
                flow.phone_confirmed = True  # typed on the call page, nothing to mishear
        return flow

    def _next(self) -> CaptureStep:
        for f in FIELDS:
            if f == "phone" and "phone" in self.data and not self.phone_confirmed:
                return CaptureStep("phone_confirm", readback=phone_readback(self.data["phone"]))
            if f not in self.data:
                return CaptureStep(f)
        if self.consent is None:
            return CaptureStep("consent")
        return CaptureStep(None)

    def start(self) -> CaptureStep:
        step = self._next()
        self.pending = step.ask
        return step

    def update(self, text: str, fields: dict | None = None) -> CaptureStep:
        fields = {k: v for k, v in (fields or {}).items() if v}
        error = None
        answer = yes_no(text)
        pending = self.pending

        if pending == "phone_confirm":
            new_phone = normalize_phone(fields.get("phone") or "") or (normalize_phone(text) if answer is not True else None)
            if new_phone and new_phone != self.data.get("phone"):
                self.data["phone"] = new_phone
            elif answer is True:
                self.phone_confirmed = True
            elif answer is False:
                self.data.pop("phone", None)
        elif pending == "consent":
            if answer is not None:
                self.consent = answer
        for key in ("name", "shop_name", "city", "gstin"):
            if fields.get(key) and key not in self.data:
                self.data[key] = str(fields[key]).strip()[:120]
        if pending == "phone" or ("phone" in fields and "phone" not in self.data):
            phone = normalize_phone(fields.get("phone") or text)
            if phone:
                self.data["phone"] = phone
                self.phone_confirmed = False
            elif pending == "phone":
                error = "invalid_phone"
        if pending in ("name", "shop_name", "city") and pending not in self.data:
            cleaned = _free_text_value(text)
            if cleaned:
                self.data[pending] = cleaned

        step = self._next()
        step.error = error
        self.pending = step.ask
        return step

    @property
    def done(self) -> bool:
        return self._next().ask is None


_FILLER = re.compile(r"^(mera|meri|my|name is|naam|hai|is|it's|its|ji|shop|dukaan|ka|ki|से|मेरा|मेरी|नाम|है|जी)\b\s*", re.I)


_TRAILING = re.compile(r"\s+(hai|hain|ji|है|हैं|जी)$", re.I)


def _free_text_value(text: str) -> str:
    """Use the raw answer as the value when extraction returned nothing ('Imran', 'Rajwada mein')."""
    value = (text or "").strip().strip(".!?।")
    for _ in range(4):
        value = _FILLER.sub("", value).strip()
        value = _TRAILING.sub("", value).strip()
    if not value or yes_no(value) is not None:
        return ""  # "theek hai", "haan", "ok done" are acknowledgements, not a name or a shop
    return value[:120]


# ------------------------------------------------------------- storage ----
def find_by_phone(db: Session, raw_phone: str | None) -> Customer | None:
    phone = normalize_phone(raw_phone)
    if not phone:
        return None
    return db.scalars(select(Customer).where(Customer.phone == phone)).first()


def last_deals_for(db: Session, customer_id: int, catalog: dict[int, ProductSpec]) -> dict[tuple[int, int], float]:
    """(product_id, tier min_qty) -> most recent unit price this customer paid."""
    rows = db.scalars(select(DealItem).where(DealItem.customer_id == customer_id).order_by(DealItem.created_at)).all()
    out: dict[tuple[int, int], float] = {}
    for row in rows:
        spec = catalog.get(row.product_id)
        if spec is None:
            continue
        out[(row.product_id, tier_for(spec, row.qty).min_qty)] = row.unit_price
    return out


def upsert_customer(db: Session, flow: CaptureFlow, language: str | None = None) -> Customer | None:
    """Save details only with consent; returns None for an anonymous deal."""
    if not flow.consent or not flow.data.get("phone"):
        return None
    cust = db.scalars(select(Customer).where(Customer.phone == flow.data["phone"])).first()
    now = utcnow()
    if cust is None:
        cust = Customer(phone=flow.data["phone"], first_seen=now, total_calls=0)
        db.add(cust)
    for key in ("name", "shop_name", "city", "gstin"):
        if flow.data.get(key):
            setattr(cust, key, flow.data[key])
    if language:
        cust.preferred_language = language
    cust.consent_saved = True
    cust.last_seen = now
    db.flush()
    return cust


def record_visit(db: Session, customer: Customer) -> None:
    customer.total_calls = (customer.total_calls or 0) + 1
    customer.last_seen = utcnow()


def save_deal(db: Session, call_id: str, customer_id: int | None, negotiator: Negotiator) -> list[DealItem]:
    rows = []
    for item in negotiator.items.values():
        if item.accepted_price is None:
            continue
        row = DealItem(call_id=call_id, customer_id=customer_id, product_id=item.product.id, qty=item.qty,
                       tier_id=item.tier.id, opening_price=item.opening, unit_price=item.accepted_price,
                       line_total=item.accepted_price * item.qty, floor_at_time=item.floor)
        db.add(row)
        rows.append(row)
    db.flush()
    return rows


def _redact(text: str, needles: list[str]) -> str:
    for n in needles:
        if n:
            text = re.sub(re.escape(n), "[redacted]", text, flags=re.I)
    return text


def delete_customer(db: Session, customer_id: int) -> bool:
    """Remove the customer's PII; deals stay, unlinked and anonymous."""
    cust = db.get(Customer, customer_id)
    if cust is None:
        return False
    needles = [cust.phone or "", (cust.phone or "")[-10:], cust.name or "", cust.shop_name or ""]
    if cust.phone:
        d = cust.phone[-10:]
        needles += [phone_readback(cust.phone), " ".join(d)]
    for call in db.scalars(select(Call).where(Call.customer_id == customer_id)):
        call.transcript = [{**t, "text": _redact(t.get("text", ""), needles)} for t in (call.transcript or [])]
        call.customer_id = None
    db.execute(update(DealItem).where(DealItem.customer_id == customer_id).values(customer_id=None))
    db.delete(cust)
    db.commit()
    return True


def search_customers(db: Session, q: str = "") -> list[Customer]:
    stmt = select(Customer).order_by(Customer.last_seen.desc())
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(Customer.name.ilike(like), Customer.phone.ilike(like), Customer.shop_name.ilike(like)))
    return list(db.scalars(stmt))


def customers_csv(db: Session) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["id", "name", "phone", "shop_name", "city", "gstin", "preferred_language", "first_seen", "last_seen",
                "total_calls", "consent_saved", "notes"])
    for c in search_customers(db):
        w.writerow([c.id, c.name, c.phone, c.shop_name, c.city, c.gstin, c.preferred_language,
                    c.first_seen.isoformat(timespec="seconds"), c.last_seen.isoformat(timespec="seconds"),
                    c.total_calls, c.consent_saved, c.notes])
    return buf.getvalue()
