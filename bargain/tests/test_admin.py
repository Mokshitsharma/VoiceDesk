import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.config import settings
from app.db import get_session
from app.main import create_app
from app.models import Customer, Product, Vendor


@pytest.fixture
def admin(monkeypatch):
    monkeypatch.setattr(settings, "database_url", "sqlite://")
    monkeypatch.setattr(settings, "seed_on_boot", True)
    monkeypatch.setattr(settings, "admin_password", "s3cret")
    with TestClient(create_app()) as c:
        assert c.post("/admin/login", data={"password": "s3cret"}, follow_redirects=False).status_code == 303
        yield c


def product_form(**over):
    data = {"pid": "", "name": "Test Cable", "aliases": "test cable, tc", "category": "Cables", "unit": "pc",
            "mrp": "300", "selling_price": "100", "cost_price": "60", "min_margin_pct": "10", "manual_floor": "",
            "strategy": "balanced", "active": "on",
            "tier_min": ["1", "10"], "tier_max": ["9", ""], "tier_open": ["100", "90"], "tier_floor": ["80", ""]}
    data.update(over)
    return data


def test_login_required_and_wrong_password(monkeypatch):
    monkeypatch.setattr(settings, "database_url", "sqlite://")
    monkeypatch.setattr(settings, "admin_password", "s3cret")
    with TestClient(create_app()) as c:
        r = c.get("/admin/products", follow_redirects=False)
        assert r.status_code == 303 and r.headers["location"] == "/admin/login"
        assert "Wrong password" in c.post("/admin/login", data={"password": "nope"}).text
        c.cookies.set("bargain_admin", "forged")
        assert c.get("/admin/products", follow_redirects=False).status_code == 303


def test_locked_without_admin_password(monkeypatch):
    monkeypatch.setattr(settings, "database_url", "sqlite://")
    monkeypatch.setattr(settings, "admin_password", "")
    with TestClient(create_app()) as c:
        assert "locked" in c.get("/admin/login").text
        assert "Wrong password" in c.post("/admin/login", data={"password": ""}).text


def test_products_list_and_edit(admin):
    page = admin.get("/admin/products").text
    assert "USB-C to USB-C Cable 1m 60W" in page and "50+" in page
    assert "profit" not in page.lower() and "revenue" not in page.lower()
    edit = admin.get("/admin/products/1").text
    assert "Effective floor" in edit and "₹90" in edit and "₹80" in edit
    assert admin.get("/admin/products/999").status_code == 404
    assert "Add tier" in admin.get("/admin/products/new").text
    assert admin.get("/admin").status_code == 200


def test_preview_shows_floor_and_ladder(admin):
    html = admin.post("/admin/products/preview", data=product_form()).text
    assert "₹80" in html and "₹70" in html  # tier 1 floor 80; tier 2 derived 60*1.1=66 -> 70
    bad = admin.post("/admin/products/preview", data=product_form(tier_min=["1", "5"])).text
    assert "overlap" in bad


def test_save_new_and_existing_product(admin):
    r = admin.post("/admin/products/save", data=product_form(), follow_redirects=False)
    assert r.status_code == 303
    pid = int(r.headers["location"].split("/")[-1].split("?")[0])
    with get_session() as db:
        p = db.get(Product, pid)
        assert p.name == "Test Cable" and [t.min_qty for t in p.tiers] == [1, 10]
    r = admin.post("/admin/products/save", data=product_form(pid=str(pid), name="Renamed", strategy="firm",
                                                             tier_min=["1"], tier_max=[""], tier_open=["95"], tier_floor=[""]),
                   follow_redirects=False)
    assert r.status_code == 303
    with get_session() as db:
        p = db.get(Product, pid)
        assert p.name == "Renamed" and len(p.tiers) == 1 and p.strategy == "firm"
    assert "Saved" in admin.get(f"/admin/products/{pid}?saved=1").text


@pytest.mark.parametrize("over,msg", [
    ({"tier_min": ["1", "5"], "tier_max": ["9", ""]}, "overlap"),
    ({"tier_min": ["2", "10"]}, "start at qty 1"),
    ({"tier_open": ["100", "120"]}, "opening price is higher"),
    ({"name": ""}, "Name is required"),
    ({"mrp": "abc"}, "must be a number"),
    ({"strategy": "greedy"}, "Strategy must be"),
    ({"cost_price": "150"}, "Cost price is above"),
    ({"tier_open": ["100", ""]}, "opening price is required"),
])
def test_save_rejects_invalid(admin, over, msg):
    r = admin.post("/admin/products/save", data=product_form(**over))
    assert r.status_code == 200 and msg in r.text


def test_save_without_tiers_uses_selling_price(admin):
    r = admin.post("/admin/products/save", data=product_form(tier_min=[""], tier_max=[""], tier_open=[""], tier_floor=[""]),
                   follow_redirects=False)
    pid = int(r.headers["location"].split("/")[-1].split("?")[0])
    with get_session() as db:
        assert [(t.min_qty, t.opening_price) for t in db.get(Product, pid).tiers] == [(1, 100)]


def test_customers_search_detail_update_delete_csv(admin):
    assert "Imran Khan" in admin.get("/admin/customers").text
    rows = admin.get("/admin/customers?q=Verma", headers={"HX-Request": "true"}).text
    assert "Sunita Verma" in rows and "Imran" not in rows and "<html" not in rows
    with get_session() as db:
        imran = db.scalars(select(Customer).where(Customer.name == "Imran Khan")).one()
    detail = admin.get(f"/admin/customers/{imran.id}").text
    assert "Deal history" in detail and "Last price per product" in detail
    r = admin.post(f"/admin/customers/{imran.id}", data={"phone": "12", "name": "x"}, follow_redirects=False)
    assert "Invalid" in r.headers["location"]
    r = admin.post(f"/admin/customers/{imran.id}", data={"phone": "9425012345"}, follow_redirects=False)
    assert "another" in r.headers["location"]
    admin.post(f"/admin/customers/{imran.id}", data={"phone": "98260 12345", "name": "Imran K", "shop_name": "Khan Mobiles",
                                                     "notes": "pays cash", "consent_saved": "on", "preferred_language": "hi"})
    with get_session() as db:
        c = db.get(Customer, imran.id)
        assert c.name == "Imran K" and c.notes == "pays cash" and c.preferred_language == "hi"
    csv = admin.get("/admin/customers.csv")
    assert csv.headers["content-type"].startswith("text/csv") and "Imran K" in csv.text
    assert admin.post(f"/admin/customers/{imran.id}/delete", follow_redirects=False).status_code == 303
    assert admin.get(f"/admin/customers/{imran.id}").status_code == 404
    assert admin.post(f"/admin/customers/{imran.id}/delete").status_code == 404
    assert admin.post("/admin/customers/9999", data={"phone": "9826012345"}).status_code == 404


def test_vendor_settings(admin):
    assert "Malwa Mobile Accessories" in admin.get("/admin/vendor").text
    admin.post("/admin/vendor", data={"name": "R", "store_name": "New Store", "city": "Bhopal", "agent_name": "",
                                      "perks": "Free delivery over 50 pcs", "lang_en": "on", "lang_hinglish": "on"})
    with get_session() as db:
        v = db.scalars(select(Vendor)).first()
        assert v.store_name == "New Store" and v.agent_name == "Riya" and v.languages == "en,hinglish"
    assert "Saved" in admin.get("/admin/vendor?saved=1").text


def test_logout(admin):
    assert admin.post("/admin/logout", follow_redirects=False).status_code == 303


def test_dashboard_cards_and_palettes(admin):
    from app.db import get_session
    from app.seed_history import seed_history
    with get_session() as db:
        seed_history(db, n=30)
    page = admin.get("/admin").text
    assert "Orders received" in page and "Orders cancelled" in page and "Asked vs closed" in page
    assert 'class="gap"' in page and 'data-palette="teal"' in page
    assert "profit" not in page.lower() and "revenue" not in page.lower()
    assert admin.get("/admin?days=7").status_code == 200 and admin.get("/admin?days=5").status_code == 200
    products = admin.get("/admin/products").text
    assert 'class="pencil"' in products and "Opens at" in products
    customers = admin.get("/admin/customers").text
    assert 'class="ccard"' in customers and 'aria-label="Edit Imran Khan"' in customers
