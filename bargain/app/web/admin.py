"""Admin panel: products + bulk tiers, customers, vendor settings. Server-rendered Jinja2 + HTMX.

Auth is a single ADMIN_PASSWORD (demo project). The session is a signed, HttpOnly, SameSite=Strict cookie.
"""
from __future__ import annotations

import hashlib
import hmac
import re
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, PlainTextResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
from itsdangerous import BadSignature, URLSafeTimedSerializer
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from ..catalog import get_vendor, load_catalog, to_spec
from ..config import settings
from ..customers import customers_csv, delete_customer, normalize_phone, search_customers
from ..db import get_session
from ..models import Call, Customer, DealItem, PriceTier, Product, Vendor
from ..negotiation.pricing import STRATEGY_STEPS, ProductSpec, Tier, effective_floor, ladder_for, validate_tiers

router = APIRouter(prefix="/admin")
templates = Jinja2Templates(directory=str(Path(__file__).parent / "templates"))


def _rupees(v) -> str:
    if v is None:
        return "-"
    return f"₹{int(v):,}" if float(v).is_integer() else f"₹{v:,.2f}"


templates.env.filters["rupees"] = _rupees
COOKIE = "bargain_admin"
MAX_AGE = 12 * 3600


def _serializer() -> URLSafeTimedSerializer:
    secret = settings.session_secret or hashlib.sha256(f"bargain::{settings.admin_password}".encode()).hexdigest()
    return URLSafeTimedSerializer(secret, salt="admin")


def is_admin(request: Request) -> bool:
    token = request.cookies.get(COOKIE)
    if not token or not settings.admin_password:
        return False
    try:
        return _serializer().loads(token, max_age=MAX_AGE) == "admin"
    except BadSignature:
        return False


def require_admin(request: Request) -> None:
    if not is_admin(request):
        raise HTTPException(status_code=303, headers={"Location": "/admin/login"})


def render(request: Request, name: str, **ctx) -> HTMLResponse:
    if "vendor_name" not in ctx:
        try:
            with get_session() as db:
                vendor = get_vendor(db)
                ctx["vendor_name"] = vendor.store_name if vendor else None
        except Exception:  # noqa: BLE001 - the sidebar subtitle is cosmetic
            ctx["vendor_name"] = None
    return templates.TemplateResponse(request, name, ctx)


# ----------------------------------------------------------------- auth ----
@router.get("/login", response_class=HTMLResponse)
async def login_page(request: Request):
    return render(request, "login.html", error=None, configured=bool(settings.admin_password))


@router.post("/login")
async def login(request: Request):
    form = await request.form()
    password = str(form.get("password") or "")
    if settings.admin_password and hmac.compare_digest(password.encode(), settings.admin_password.encode()):
        resp = RedirectResponse("/admin/products", status_code=303)
        resp.set_cookie(COOKIE, _serializer().dumps("admin"), max_age=MAX_AGE, httponly=True, samesite="strict",
                        secure=request.url.scheme == "https")
        return resp
    return render(request, "login.html", error="Wrong password.", configured=bool(settings.admin_password))


@router.post("/logout")
async def logout():
    resp = RedirectResponse("/admin/login", status_code=303)
    resp.delete_cookie(COOKIE)
    return resp


@router.get("", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def admin_home(request: Request, days: int = 30):
    from ..dashboard import build
    days = days if days in (7, 30, 90) else 30
    with get_session() as db:
        d = build(db, days=days)
    return render(request, "dashboard.html", d=d, days=days)


# ------------------------------------------------------------- products ----
def tier_rows(spec: ProductSpec) -> list[dict]:
    """Per tier: opening, effective floor and the concession ladder (what 'simulate ladder' shows)."""
    return [{"label": t.label, "opening": t.opening_price, "floor": effective_floor(spec, t.min_qty),
             "explicit_floor": t.floor_price, "ladder": ladder_for(spec, t.min_qty)} for t in spec.all_tiers()]


@router.get("/products", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def products(request: Request):
    with get_session() as db:
        rows = db.scalars(select(Product).options(selectinload(Product.tiers)).order_by(Product.category, Product.name)).all()
        items = [{"p": p, "tiers": tier_rows(to_spec(p))} for p in rows]
    categories = sorted({row["p"].category for row in items if row["p"].category})
    return render(request, "products.html", items=items, categories=categories)


def _num(value, field: str, errors: list[str], required: bool = True, minimum: float = 0.0) -> float | None:
    raw = str(value or "").strip()
    if not raw:
        if required:
            errors.append(f"{field} is required.")
        return None
    try:
        num = float(raw)
    except ValueError:
        errors.append(f"{field} must be a number.")
        return None
    if num < minimum:
        errors.append(f"{field} must be at least {minimum:g}.")
    return num


def parse_product_form(form) -> tuple[dict, list[Tier], list[str]]:
    errors: list[str] = []
    data = {
        "name": str(form.get("name") or "").strip()[:120],
        "aliases": ", ".join(a.strip() for a in str(form.get("aliases") or "").split(",") if a.strip())[:1000],
        "category": str(form.get("category") or "").strip()[:60],
        "unit": str(form.get("unit") or "pc").strip()[:20] or "pc",
        "mrp": _num(form.get("mrp"), "MRP", errors),
        "selling_price": _num(form.get("selling_price"), "Selling price", errors),
        "cost_price": _num(form.get("cost_price"), "Cost price", errors),
        "min_margin_pct": _num(form.get("min_margin_pct"), "Min margin %", errors),
        "manual_floor": _num(form.get("manual_floor"), "Manual floor", errors, required=False),
        "strategy": str(form.get("strategy") or "balanced"),
        "active": form.get("active") in ("on", "true", "1"),
    }
    if not data["name"]:
        errors.append("Name is required.")
    if data["strategy"] not in STRATEGY_STEPS:
        errors.append("Strategy must be firm, balanced or flexible.")
    tiers: list[Tier] = []
    mins, maxs = form.getlist("tier_min"), form.getlist("tier_max")
    opens, floors = form.getlist("tier_open"), form.getlist("tier_floor")

    def at(values, i):
        return values[i] if i < len(values) else ""

    for i, raw_min in enumerate(mins):
        if not str(raw_min).strip() and not str(at(opens, i)).strip():
            continue  # blank row
        tmin = _num(raw_min, f"Tier {i + 1} min qty", errors, minimum=1)
        tmax = _num(at(maxs, i), f"Tier {i + 1} max qty", errors, required=False, minimum=1)
        topen = _num(at(opens, i), f"Tier {i + 1} opening price", errors, minimum=0.01)
        tfloor = _num(at(floors, i), f"Tier {i + 1} floor", errors, required=False)
        if tmin is not None and topen is not None:
            tiers.append(Tier(int(tmin), int(tmax) if tmax is not None else None, topen, tfloor))
    errors += validate_tiers(tiers)
    if not tiers and data["selling_price"]:
        tiers = [Tier(1, None, data["selling_price"], None)]
    if data["cost_price"] and data["selling_price"] and data["cost_price"] > data["selling_price"]:
        errors.append("Cost price is above the selling price.")
    return data, tiers, errors


def _spec_from(data: dict, tiers: list[Tier]) -> ProductSpec | None:
    if None in (data["selling_price"], data["cost_price"], data["min_margin_pct"]):
        return None
    return ProductSpec(id=0, name=data["name"] or "preview", selling_price=data["selling_price"],
                       cost_price=data["cost_price"], min_margin_pct=data["min_margin_pct"],
                       manual_floor=data["manual_floor"], strategy=data["strategy"], tiers=tuple(tiers))


@router.get("/products/new", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def product_new(request: Request):
    blank = {"name": "", "aliases": "", "category": "", "unit": "pc", "mrp": "", "selling_price": "", "cost_price": "",
             "min_margin_pct": 10, "manual_floor": "", "strategy": "balanced", "active": True}
    tiers = [Tier(1, 9, 0, None), Tier(10, 49, 0, None), Tier(50, None, 0, None)]
    return render(request, "product_form.html", product=blank, pid=None, tiers=tiers, errors=[], preview=None,
                  strategies=STRATEGY_STEPS, saved=False)


@router.get("/products/{pid}", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def product_edit(request: Request, pid: int, saved: int = 0):
    with get_session() as db:
        p = db.get(Product, pid)
        if p is None:
            raise HTTPException(404)
        spec = to_spec(p)
        product = {c: getattr(p, c) for c in ("name", "aliases", "category", "unit", "mrp", "selling_price", "cost_price",
                                              "min_margin_pct", "manual_floor", "strategy", "active")}
    return render(request, "product_form.html", product=product, pid=pid, tiers=list(spec.all_tiers()), errors=[],
                  preview=tier_rows(spec), strategies=STRATEGY_STEPS, saved=bool(saved))


@router.post("/products/preview", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def product_preview(request: Request):
    data, tiers, errors = parse_product_form(await request.form())
    spec = _spec_from(data, tiers)
    rows = tier_rows(spec) if spec and not errors else None
    return render(request, "_preview.html", preview=rows, errors=errors)


@router.post("/products/save", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def product_save(request: Request):
    form = await request.form()
    pid = int(form["pid"]) if str(form.get("pid") or "").isdigit() else None
    data, tiers, errors = parse_product_form(form)
    if errors:
        return render(request, "product_form.html", product=data, pid=pid, tiers=tiers or [Tier(1, None, 0, None)],
                      errors=errors, preview=None, strategies=STRATEGY_STEPS, saved=False)
    with get_session() as db:
        p = db.get(Product, pid) if pid else Product()
        if p is None:
            raise HTTPException(404)
        for k, v in data.items():
            setattr(p, k, v)
        p.tiers = [PriceTier(min_qty=t.min_qty, max_qty=t.max_qty, opening_price=t.opening_price,
                             floor_price=t.floor_price) for t in tiers]
        if not pid:
            db.add(p)
        db.commit()
        pid = p.id
    return RedirectResponse(f"/admin/products/{pid}?saved=1", status_code=303)


# ------------------------------------------------------------ customers ----
@router.get("/customers", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def customers(request: Request, q: str = ""):
    with get_session() as db:
        rows = search_customers(db, q[:60])
    if request.headers.get("hx-request"):
        return render(request, "_customer_rows.html", rows=rows)
    return render(request, "customers.html", rows=rows, q=q)


@router.get("/customers.csv", dependencies=[Depends(require_admin)])
async def customers_export():
    with get_session() as db:
        body = customers_csv(db)
    return PlainTextResponse(body, media_type="text/csv",
                             headers={"Content-Disposition": "attachment; filename=customers.csv"})


@router.get("/customers/{cid}", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def customer_detail(request: Request, cid: int, error: str = ""):
    with get_session() as db:
        c = db.get(Customer, cid)
        if c is None:
            raise HTTPException(404)
        calls = db.scalars(select(Call).where(Call.customer_id == cid).order_by(Call.started_at.desc())).all()
        deals = db.execute(
            select(DealItem, Product.name).join(Product, Product.id == DealItem.product_id)
            .where(DealItem.customer_id == cid).order_by(DealItem.created_at.desc())
        ).all()
        catalog = load_catalog(db, active_only=False)
        rows, last = [], {}
        for item, name in deals:
            spec = catalog.get(item.product_id)
            tier = next((t.label for t in spec.all_tiers() if t.contains(item.qty)), "") if spec else ""
            rows.append({"item": item, "name": name, "tier": tier})
            last.setdefault((name, tier), {"price": item.unit_price, "qty": item.qty, "date": item.created_at})
    return render(request, "customer_detail.html", c=c, calls=calls, deals=rows, last=last, error=error[:120])


@router.post("/customers/{cid}", dependencies=[Depends(require_admin)])
async def customer_update(request: Request, cid: int):
    form = await request.form()
    with get_session() as db:
        c = db.get(Customer, cid)
        if c is None:
            raise HTTPException(404)
        phone = normalize_phone(str(form.get("phone") or ""))
        if not phone:
            return RedirectResponse(f"/admin/customers/{cid}?error=Invalid+Indian+mobile+number", status_code=303)
        if db.scalars(select(Customer).where(Customer.phone == phone, Customer.id != cid)).first():
            return RedirectResponse(f"/admin/customers/{cid}?error=Phone+belongs+to+another+customer", status_code=303)
        c.phone = phone
        for key in ("name", "shop_name", "city", "gstin", "preferred_language"):
            value = str(form.get(key) or "").strip()[:160]
            setattr(c, key, value or None)
        c.notes = str(form.get("notes") or "")[:2000]
        c.consent_saved = form.get("consent_saved") in ("on", "true", "1")
        db.commit()
    return RedirectResponse(f"/admin/customers/{cid}", status_code=303)


@router.post("/customers/{cid}/delete", dependencies=[Depends(require_admin)])
async def customer_delete(cid: int):
    with get_session() as db:
        if not delete_customer(db, cid):
            raise HTTPException(404)
    return RedirectResponse("/admin/customers", status_code=303)


# --------------------------------------------------------------- vendor ----
@router.get("/vendor", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def vendor_page(request: Request, saved: int = 0):
    with get_session() as db:
        v = get_vendor(db)
    return render(request, "vendor.html", v=v, saved=bool(saved))


@router.post("/vendor", dependencies=[Depends(require_admin)])
async def vendor_save(request: Request):
    form = await request.form()
    with get_session() as db:
        v = get_vendor(db) or Vendor(name="", store_name="")
        v.name = str(form.get("name") or "").strip()[:120]
        v.store_name = str(form.get("store_name") or "").strip()[:160]
        v.city = str(form.get("city") or "").strip()[:80]
        v.agent_name = str(form.get("agent_name") or "").strip()[:40] or "Riya"
        v.perks = str(form.get("perks") or "").strip()[:1000]
        v.languages = ",".join(lang for lang in ("en", "hi", "hinglish") if form.get(f"lang_{lang}")) or "en"
        db.add(v)
        db.commit()
    return RedirectResponse("/admin/vendor?saved=1", status_code=303)


# ------------------------------------------------------------ analytics ----
SOURCES = {"live": ("web", "seed"), "web": ("web",), "sim": ("sim",), "all": ("web", "seed", "sim")}


@router.get("/analytics", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def analytics_page(request: Request, source: str = "live"):
    from ..analytics import compute
    source = source if source in SOURCES else "live"
    with get_session() as db:
        stats = compute(db, SOURCES[source])
    return render(request, "analytics.html", s=stats, source=source, sources=list(SOURCES))


@router.get("/calls", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def calls_page(request: Request, source: str = "all"):
    source = source if source in SOURCES else "all"
    with get_session() as db:
        rows = db.execute(
            select(Call, Customer.name).outerjoin(Customer, Customer.id == Call.customer_id)
            .where(Call.source.in_(SOURCES[source])).order_by(Call.started_at.desc()).limit(300)
        ).all()
        totals: dict[str, float] = {}
        for item in db.scalars(select(DealItem)):
            totals[item.call_id] = totals.get(item.call_id, 0) + item.line_total
    calls = [{"c": c, "customer": name, "deal_total": totals.get(c.id),
              "turns": sum(1 for t in (c.transcript or []) if t.get("role") == "user")} for c, name in rows]
    return render(request, "calls.html", calls=calls, source=source, sources=list(SOURCES))


@router.get("/calls/{call_id}", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def call_detail(request: Request, call_id: str):
    with get_session() as db:
        call = db.get(Call, call_id[:36])
        if call is None:
            raise HTTPException(404)
        customer = db.get(Customer, call.customer_id) if call.customer_id else None
        items = db.execute(select(DealItem, Product.name).join(Product, Product.id == DealItem.product_id)
                           .where(DealItem.call_id == call.id)).all()
        names = {p.id: p.name for p in db.scalars(select(Product))}
    return render(request, "call_detail.html", call=call, customer=customer, items=items, names=names,
                  recordings=recordings_for(call.id))


_REC_NAME = re.compile(r"^\d{4}-t\d{3}-(caller|agent)\.(wav|mp3)$")


def recordings_for(call_id: str) -> list[dict]:
    folder = settings.recordings_dir / Path(call_id).name
    if not folder.is_dir():
        return []
    out = []
    for f in sorted(folder.iterdir()):
        if _REC_NAME.match(f.name):
            out.append({"name": f.name, "turn": int(f.name[6:9]), "role": f.name.split("-")[2].split(".")[0]})
    return out


@router.get("/calls/{call_id}/rec/{name}", dependencies=[Depends(require_admin)])
async def call_recording(call_id: str, name: str):
    from fastapi.responses import FileResponse
    if not _REC_NAME.match(name):
        raise HTTPException(404)
    path = settings.recordings_dir / Path(call_id[:36]).name / name
    if not path.is_file():
        raise HTTPException(404)
    return FileResponse(path, media_type="audio/wav" if name.endswith(".wav") else "audio/mpeg")


# ------------------------------------------------------------- red team ----
def _sim_state(request: Request) -> dict:
    if not hasattr(request.app.state, "sim"):
        request.app.state.sim = {"running": False, "done": 0, "total": 0, "error": None, "last": None}
    return request.app.state.sim


def _load_report(name: str) -> dict | None:
    import json

    from ..sim.runner import REPORT_DIR
    path = REPORT_DIR / Path(name).name
    if not path.name.startswith("sim-") or not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


@router.get("/sim", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def sim_page(request: Request, report: str = ""):
    from ..sim.personas import PERSONAS
    from ..sim.runner import list_reports
    reports = [p.name for p in list_reports()]
    chosen = report or (reports[0] if reports else "")
    return render(request, "sim.html", reports=reports, chosen=chosen, r=_load_report(chosen) if chosen else None,
                  state=_sim_state(request), personas=list(PERSONAS), llm=bool(request.app.state.groq))


@router.get("/sim/status", response_class=HTMLResponse, dependencies=[Depends(require_admin)])
async def sim_status(request: Request):
    return render(request, "_sim_status.html", state=_sim_state(request))


@router.post("/sim/run", dependencies=[Depends(require_admin)])
async def sim_run(request: Request):
    import asyncio

    from ..sim.runner import run_suite, save_report
    state = _sim_state(request)
    if state["running"]:
        return RedirectResponse("/admin/sim", status_code=303)
    form = await request.form()
    n = max(1, min(int(form.get("n") or 1), 3))
    products = max(1, min(int(form.get("products") or 2), 5))
    state.update(running=True, done=0, total=0, error=None)

    def progress(done: int, total: int) -> None:
        state.update(done=done, total=total)

    async def job() -> None:
        try:
            report = await run_suite(n=n, product_sample=products, max_turns=12, delay=1.0 if request.app.state.groq else 0.0,
                                     groq=request.app.state.groq, progress=progress)
            state["last"] = save_report(report).name
        except Exception as exc:  # noqa: BLE001 - surface any failure on the page
            state["error"] = f"{type(exc).__name__}: {exc}"
        finally:
            state["running"] = False

    state["task"] = asyncio.create_task(job())
    return RedirectResponse("/admin/sim", status_code=303)
