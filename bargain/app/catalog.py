"""Bridges ORM rows to the pure pricing specs the engine works on."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .models import Product, Vendor
from .negotiation.pricing import ProductSpec, Tier


def split_aliases(raw: str) -> tuple[str, ...]:
    return tuple(a.strip() for a in (raw or "").split(",") if a.strip())


def to_spec(p: Product) -> ProductSpec:
    return ProductSpec(
        id=p.id,
        name=p.name,
        selling_price=p.selling_price,
        cost_price=p.cost_price,
        min_margin_pct=p.min_margin_pct,
        manual_floor=p.manual_floor,
        strategy=p.strategy,
        tiers=tuple(Tier(t.min_qty, t.max_qty, t.opening_price, t.floor_price, t.id) for t in p.tiers),
        aliases=split_aliases(p.aliases),
        unit=p.unit,
        mrp=p.mrp,
        category=p.category,
    )


def load_catalog(db: Session, active_only: bool = True) -> dict[int, ProductSpec]:
    stmt = select(Product).options(selectinload(Product.tiers)).order_by(Product.id)
    if active_only:
        stmt = stmt.where(Product.active.is_(True))
    return {p.id: to_spec(p) for p in db.scalars(stmt)}


def get_vendor(db: Session) -> Vendor | None:
    return db.scalars(select(Vendor).order_by(Vendor.id)).first()
