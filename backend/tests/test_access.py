from dataclasses import replace
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app.access import OWNER
from backend.app.config import Settings
from backend.app.main import create_app
from backend.tests.test_inventory import advance, sale, sales
from backend.tests.test_inventory import inventory as inventory
from backend.tests.test_manufacturing import app as app
from backend.tests.test_manufacturing import command
from backend.tests.test_manufacturing_records import apply, job
from backend.tests.test_manufacturing_records import process as process

HEADERS = {"X-SalesTrackr-Request": "1"}
ACCESS = "/api/settings/access"
ROLES = [
    {"id": name, "name": name.title(), "permissions": [f"{name}.access"]}
    for name in ("sales", "service", "product")
]
USERS = [
    {"email": "staff@gmail.com", "roles": ["sales", "service"]},
    {"email": "admin@example.com", "roles": ["admin"]},
]


def assign(client, users=USERS, version=0, roles=ROLES):
    return client.put(ACCESS, json={"version": version, "roles": roles, "users": users}, headers=HEADERS)


def switch(client, email):
    client.cookies.set(f"trackr-demo-{client.base_url.port}", email)


def updates_only(client, trackr):
    role = {"id": "editor", "name": "Editor", "permissions": [f"{trackr}.update"]}
    assert assign(client, [{"email": "editor@gmail.com", "roles": ["editor"]}], roles=[role]).is_success
    switch(client, "editor@gmail.com")


@pytest.fixture
def settings(tmp_path):
    return Settings("demo", tmp_path, "", "", "", "", False)


@pytest.fixture
def client(settings):
    with TestClient(create_app(settings), base_url="http://localhost:8017") as client:
        assert assign(client).status_code == 200
        yield client


def test_union_persistence_stale_changes_and_revocation(client, settings):
    switch(client, "Staff@Gmail.com")
    assert client.get("/api/me").json()["permissions"] == ["sales.access", "service.access"]
    assert client.get("/api/dashboard").status_code == 200
    assert client.get("/api/manufacturing/meta").status_code == 403
    assert client.get(ACCESS).status_code == assign(client).status_code == 403
    with TestClient(create_app(settings)) as owner:
        assert assign(owner).status_code == 409
        assert assign(owner, USERS[1:], 1).status_code == 200
    assert client.get("/api/dashboard").status_code == 403
    assert client.get("/api/me").json()["permissions"] == []
    switch(client, "unlisted@gmail.com")
    assert client.get("/api/status").status_code == 403


def test_admin_cannot_change_admin_membership_or_restore(client):
    switch(client, "admin@example.com")
    assert client.get(ACCESS).status_code == 200
    assert assign(client, USERS[1:], 1).status_code == 200
    assert assign(client, [], 2).status_code == 403
    assert assign(client, [*USERS, {"email": "new@gmail.com", "roles": ["admin"]}], 2).status_code == 403
    for path in ("inspect", "restore"):
        assert client.post(f"/api/backups/{path}", json={}, headers=HEADERS).status_code == 403
    assert client.post("/api/settings/backup-recovery", json={"weeklyEnabled": True},
                       headers=HEADERS).status_code == 403


def test_protected_owner_and_permission_catalog(client):
    for user in ({"email": OWNER.upper(), "roles": ["sales"]}, USERS[0], {"email": "a@b.co", "roles": ["x"]}):
        assert assign(client, [*USERS, user], 1).status_code == 422
    for change in ({"permissions": ["admin"]}, {"id": "admin"}, {"name": "Owner"}):
        assert assign(client, [], 1, [{**ROLES[0], **change}]).status_code == 422
    for permissions in (["sales.access", "sales.update"], ["sales.update"] * 2, ["service.unknown"]):
        assert assign(client, [], 1, [{**ROLES[0], "permissions": permissions}]).status_code == 422
    assert assign(client, [*USERS, {**USERS[0], "email": "STAFF@gmail.com"}], 1).status_code == 422
    assert assign(client, [], 1, [*ROLES, {**ROLES[0], "id": "extra", "name": "SALES"}]).status_code == 422


def test_empty_grants_and_orphaned_assignments_are_rejected(client):
    assert assign(client, [{"email": "empty@gmail.com", "roles": []}], 1).status_code == 422
    assert assign(client, [], 1, [{**ROLES[0], "permissions": []}]).status_code == 422
    assert assign(client, USERS, 1, ROLES[1:]).status_code == 422
    assert client.get(ACCESS).json()["users"] == USERS


def test_unassigned_email_has_no_business_or_management_access(client):
    switch(client, "unknown@gmail.com")
    identity = client.get("/api/me").json()
    assert not identity["permissions"] and not identity["isAdmin"] and not identity["isOwner"]
    for path in ("/dashboard", "/accounts", "/service-records", "/manufacturing/products",
                 "/settings/access", "/settings/backup-recovery", "/backups/sample/download"):
        assert client.get("/api" + path).status_code == 403
    for path in ("/writes/prepare", "/records", "/manufacturing/records", "/service-records",
                 "/backups", "/backups/inspect", "/backups/restore"):
        assert client.post("/api" + path, json={}, headers=HEADERS).status_code == 403


@pytest.mark.parametrize(("role", "blocked", "kind"), [
    ("service", ["/accounts/pdf", "/records", "/entities/record/abc/history", "/dashboard"], "record"),
    ("sales", ["/service-records", "/entities/service_record/abc", "/engineers", "/next-service"],
     "engineer"),
    ("product", ["/parts/history", "/accounts", "/records/orders/pdf", "/contacts"], "account"),
])
def test_workspace_boundaries(client, role, blocked, kind):
    assert assign(client, [{"email": "staff@gmail.com", "roles": [role]}], 1).status_code == 200
    switch(client, "staff@gmail.com")
    for path in blocked:
        assert client.get("/api" + path).status_code == 403
    prepared = client.post("/api/writes/prepare", json={"entityType": kind}, headers=HEADERS)
    assert prepared.status_code == 403
    if role != "product":
        for path in ("records", "tools", "inventory/low-stock"):
            assert client.get("/api/manufacturing/" + path).status_code == 403
    if role == "service":
        assert client.get("/api/accounts").status_code == 200
        assert client.post("/api/accounts", json={}, headers=HEADERS).status_code == 403


def test_all_trackrs_do_not_grant_admin(client):
    everyone = [{"email": "all@gmail.com", "roles": ["sales", "service", "product"]}]
    assert assign(client, everyone, 1).is_success
    switch(client, "all@gmail.com")
    for path in (ACCESS, "/api/backups/abc/download", "/api/settings/backup-recovery",
                 "/api/manufacturing/settings/spreadsheet", "/api/settings/record-cleanup"):
        assert client.get(path).status_code == 403
    assert client.post("/api/backups", json={}, headers=HEADERS).status_code == 403


def test_update_only_blocks_creation_and_directory_writes(client):
    role = {"id": "updates", "name": "Updates",
            "permissions": ["sales.update", "service.update", "product.update"]}
    users = [{"email": "editor@gmail.com", "roles": ["updates"]},
             {"email": "mixed@gmail.com", "roles": ["updates", "sales"]}]
    assert assign(client, users, 1, [*ROLES, role]).is_success
    switch(client, "editor@gmail.com")
    assert client.get("/api/dashboard").is_success
    assert client.get(ACCESS).status_code == 403
    for kind in ("record", "account", "contact", "model", "service_record", "service_plan", "engineer"):
        body = {"entityType": kind}
        assert client.post("/api/writes/prepare", headers=HEADERS, json=body).status_code == 403
        if kind in ("account", "contact", "model", "engineer"):
            body["entityId"] = "a" * 32
            assert client.post("/api/writes/prepare", headers=HEADERS, json=body).status_code == 403
    for path in ("accounts", "contacts", "records", "models", "parts/history", "service-records",
                 "engineers", "next-service", "service-records/abc/uploads", "manufacturing/products",
                 "manufacturing/records", "manufacturing/products/abc/stock", "backups"):
        assert client.post("/api/" + path, headers=HEADERS, json={}).status_code == 403, path
    for path in ("accounts/abc", "contacts/abc", "models/abc", "parts/history/abc", "engineers/abc"):
        assert client.patch("/api/" + path, headers=HEADERS, json={}).status_code == 403, path
    for path in ("manufacturing/products/abc", "manufacturing/steps/abc", "accounts/abc/machines/def"):
        assert client.put("/api/" + path, headers=HEADERS, json={}).status_code == 403, path
    switch(client, "mixed@gmail.com")
    assert client.get("/api/me").json()["permissions"] == ["product.update", "sales.access", "service.update"]
    assert client.post("/api/writes/prepare", headers=HEADERS, json={"entityType": "account"}).is_success
    assert client.post("/api/service-records", headers=HEADERS, json={}).status_code == 403


def test_sales_editor_can_finish_or_discard_existing_sales_but_not_edit_customer(inventory):
    client, _, product, account = inventory
    row, unwanted = sale(inventory, parts=[]), sale(inventory)
    updates_only(client, "sales")
    assert client.get("/api/manufacturing/products").status_code == 403
    assert client.get("/api/manufacturing/inventory/order-shortages").is_success
    sales(client, "account", {"name": "Changed"}, account, method="PATCH", expected=403)
    row = sales(client, "record", {"productNotes": "Bearing"}, row, "/product-notes", method="PATCH")
    line = {"id": uuid4().hex, "productId": product["id"], "quantity": 2}
    row = sales(client, "record", {"parts": [line]}, row, "/parts", method="PATCH")
    row = advance(client, row, "follow_up")
    row = sales(client, "record", {"note": "Confirmed"}, row, "/followups")
    for stage in ("order_received", "dispatched", "delivered"):
        row = advance(client, row, stage)
    row = sales(client, "record", {"received": True}, row, "/payment")
    row = sales(client, "record", {"received": True}, row, "/feedback")
    assert row["data"]["feedbackReceived"] and row["actor"] == "editor@gmail.com"
    assert sales(client, "record", {"reason": "Duplicate"}, unwanted, "/discard")["data"]["discarded"]


def test_product_editor_can_run_jobs_but_not_change_process_or_manual_stock(process):
    client, _, product, company, _, _, _, individual = process
    current, _ = job(client, product)
    updates_only(client, "product")
    assert client.get("/api/models").is_success
    assert client.get("/api/parts/catalog").is_success
    assert client.get("/api/records").status_code == 403
    for path in ("steps", "stock", "drive-folder", "reorder"):
        assert command(client, f"/products/{product['id']}/{path}", {})[0].status_code == 403
    current = apply(client, current, "quantity", quantity=3, reason="Correct batch")
    current = apply(client, current, "assign", supplierId=company["id"])
    current = apply(client, current, "reassign", supplierId=individual["id"], reason="Change supplier")
    current = apply(client, current, "complete")
    current = apply(client, current, "undo", stepId=current["operations"][0]["id"], reason="Recheck")
    assert current["completedCount"] == 0 and current["quantity"] == 3
    assert apply(client, current, "cancel", reason="Order withdrawn")["status"] == "cancelled"


def test_production_uses_only_verified_iap_email(settings):
    production = replace(settings, mode="production")
    with TestClient(create_app(production, Mock()), base_url="https://localhost:8017") as client:
        switch(client, OWNER)
        assert client.get(ACCESS).status_code == 401
        with patch("backend.app.auth._keys.get_signing_key_from_jwt"), \
                patch("backend.app.auth.jwt.decode", return_value={"email": "unknown@gmail.com"}):
            assert client.get(ACCESS, headers={"X-Goog-IAP-JWT-Assertion": "test"}).status_code == 403
