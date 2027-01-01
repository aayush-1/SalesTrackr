import os
from dataclasses import replace
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app.backups import archive, read_archive
from backend.app.config import Settings
from backend.app.main import create_app
from backend.tests.test_sales import HEADERS, write


@pytest.fixture(params=["drive", "firestore"])
def client(request, tmp_path):
    settings = Settings("demo", tmp_path, "", "", "", "", False)
    if request.param == "firestore":
        if not os.getenv("FIRESTORE_EMULATOR_HOST"):
            pytest.skip("Requires the local Firestore emulator.")
        settings = replace(settings, storage_backend="firestore", firestore_project="demo-spic-tests",
                           firestore_workspace=uuid4().hex)
    with TestClient(create_app(settings)) as client:
        if request.param == "firestore":
            original = client.request
            def send(method, url, **kwargs):
                kwargs["headers"] = {**(kwargs.get("headers") or {}),
                                     "X-SalesTrackr-Generation": client.app.state.repo.generation}
                return original(method, url, **kwargs)
            client.request = send
        yield client


def create(client, kind, data):
    response, _ = write(client, kind, data)
    assert response.status_code == 200, response.text
    return response.json()["revision"]


def stage(client, row, target):
    response, _ = write(client, "record", {"stage": target},
                        f"/api/records/{row['entityId']}/stage", row)
    assert response.status_code == 200, response.text
    return response.json()["revision"]


def payment(client, row, expected=200, **fields):
    response, sent = write(client, "record", fields, f"/api/records/{row['entityId']}/payment", row)
    assert response.status_code == expected, response.text
    return response, sent


def setup(client, percentage=7.5):
    account = create(client, "account", {"name": "SPIC customer"})
    contact = create(client, "contact", {"accountId": account["entityId"], "name": "Installation person",
                                        "spicPercentage": percentage})
    row = create(client, "record", {"accountId": account["entityId"]})
    return account, contact, row


def confirmed(spic):
    return {"spicPaid": True, "spicContactId": spic["contactId"], "spicPercentage": spic["percentage"]}


def test_contact_validation_multiple_spics_and_ordinary_contacts(client):
    account = create(client, "account", {"name": "Contact validation"})
    for percentage in (0, -1, 100.01, "nan", "inf"):
        response, _ = write(client, "contact", {"accountId": account["entityId"], "name": "Invalid",
                                               "spicPercentage": percentage})
        assert response.status_code == 422
    spic = create(client, "contact", {"accountId": account["entityId"], "name": "SPIC", "spicPercentage": 5})
    ordinary = create(client, "contact", {"accountId": account["entityId"], "name": "Normal contact"})
    additional, _ = write(client, "contact", {"accountId": account["entityId"], "name": "Other",
                                            "spicPercentage": 2})
    assert additional.status_code == 200
    additional, _ = write(client, "contact", {**ordinary["data"], "spicPercentage": 2},
                         f"/api/contacts/{ordinary['entityId']}", ordinary, method="PATCH")
    assert additional.status_code == 200
    updated, _ = write(client, "contact", {**spic["data"], "spicPercentage": 100},
                       f"/api/contacts/{spic['entityId']}", spic, method="PATCH")
    assert updated.status_code == 200


def test_receipt_requires_spic_and_closes_only_after_delivery_with_audited_retry(client):
    _, contact, row = setup(client)
    detail = client.get(f"/api/records/{row['entityId']}/detail").json()
    assert detail["related"]["spics"][0]["contactId"] == contact["entityId"]
    assert row["data"]["contactId"] is None
    for target in ("follow_up", "order_received", "dispatched", "delivered"):
        row = stage(client, row, target)
    assert row["data"]["spics"][0]["percentage"] == 7.5
    payment(client, row, expected=422, received=True)
    payment(client, row, expected=422, received=True, spicPaid=False)
    payment(client, row, expected=409, received=True, spicPaid=True,
            spicContactId=contact["entityId"], spicPercentage=8)
    assert client.get(f"/api/entities/record/{row['entityId']}").json()["revision"] == row
    response, sent = payment(client, row, received=True, note="Customer receipt and installation payout",
                             **confirmed(row["data"]["spics"][0]))
    saved = response.json()["revision"]
    assert saved["data"]["stageDates"].get("closed")
    assert saved["data"]["spics"][0]["paidOn"] == saved["data"]["paymentReceivedOn"]
    repeated = client.post(f"/api/records/{row['entityId']}/payment", headers=HEADERS, json=sent)
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["revision"] == saved
    payment(client, saved, expected=409, spicPaid=False)
    payment(client, saved, expected=422, received=False)
    repo = client.app.state.repo
    revisions = repo.snapshot()[0] if hasattr(repo, "snapshot") else [
        raw for entity_id in repo.heads for raw in repo.read_history(entity_id)
    ]
    content, _ = archive(revisions, source="manual", operation_id=uuid4().hex, actor="local-demo",
                         control={"generation": getattr(repo, "generation", None), "sequence": 0})
    restored, _ = read_archive(content)
    restored_row = next(raw for raw in restored if raw["id"] == saved["id"])
    assert restored_row["data"]["spics"] == saved["data"]["spics"]


def test_snapshot_survives_contact_changes_and_new_orders_use_new_percentage(client):
    account, contact, row = setup(client)
    row = stage(client, stage(client, row, "follow_up"), "order_received")
    edited, _ = write(client, "contact", {
        **contact["data"], "name": "Changed person", "phone": "LOCAL-DEMO-UPDATED", "spicPercentage": 12,
    },
                      f"/api/contacts/{contact['entityId']}", contact, method="PATCH")
    assert edited.status_code == 200, edited.text
    edited = edited.json()["revision"]
    assert edited["entityId"] == contact["entityId"]
    second = create(client, "record", {"accountId": account["entityId"]})
    second = stage(client, stage(client, second, "follow_up"), "order_received")
    assert second["data"]["spics"][0]["percentage"] == 12
    assert second["data"]["spics"][0]["contactName"] == "Changed person"
    assert second["data"]["spics"][0]["contactPhone"] == "LOCAL-DEMO-UPDATED"
    assert second["data"]["spics"][0]["contactId"] == contact["entityId"]
    detail = client.get(f"/api/records/{row['entityId']}/detail").json()
    assert detail["related"]["spics"][0]["percentage"] == 7.5
    assert detail["related"]["spics"][0]["contactName"] == contact["data"]["name"]
    assert detail["related"]["spics"][0]["contactPhone"] == contact["data"]["phone"]
    assert detail["related"]["account"]["entityId"] == account["entityId"]
    row = payment(client, row, received=True, **confirmed(row["data"]["spics"][0]))[0].json()["revision"]
    assert "closed" not in row["data"]["stageDates"]
    row = stage(client, stage(client, row, "dispatched"), "delivered")
    assert row["data"]["spics"][0]["contactName"] == "Installation person"
    assert row["data"]["stageDates"].get("closed")
    untagged, _ = write(client, "contact", {**edited["data"], "spicPercentage": None},
                       f"/api/contacts/{contact['entityId']}", edited, method="PATCH")
    assert untagged.status_code == 200, untagged.text
    third = create(client, "record", {"accountId": account["entityId"]})
    third = stage(client, stage(client, third, "follow_up"), "order_received")
    assert not third["data"]["spics"]
    historical = client.get(f"/api/records/{row['entityId']}/detail").json()
    assert historical["related"]["spics"] == row["data"]["spics"]


def test_old_unpaid_order_is_checked_but_already_paid_history_is_not_rewritten(client):
    account = create(client, "account", {"name": "Older order"})
    rows = []
    for _ in range(2):
        row = create(client, "record", {"accountId": account["entityId"]})
        for target in ("follow_up", "order_received", "dispatched", "delivered"):
            row = stage(client, row, target)
        rows.append(row)
    paid = payment(client, rows[1], received=True)[0].json()["revision"]
    contact = create(client, "contact", {"accountId": account["entityId"], "name": "New installation person",
                                        "spicPercentage": 4})
    # Simulate an immutable record from the pre-SPIC application.
    repo = client.app.state.repo
    old = {**rows[0], "id": uuid4().hex, "parents": [rows[0]["id"]],
           "fingerprint": uuid4().hex, "data": {
               key: value for key, value in rows[0]["data"].items()
               if key not in ("spicChecked", "spic", "spics")
           }}
    repo.commit(old)
    payment(client, old, expected=422, received=True)
    response, _ = payment(client, old, received=True, spicPaid=True,
                          spicContactId=contact["entityId"], spicPercentage=4)
    assert response.json()["revision"]["data"]["spics"][0]["paid"]
    assert not client.get(f"/api/records/{paid['entityId']}/detail").json()["related"].get("spics")
    assert client.get(f"/api/entities/record/{paid['entityId']}").json()["revision"] == paid


def test_corrections_reset_spic_only_when_order_is_removed(client):
    _, _, row = setup(client)
    row = stage(client, stage(client, row, "follow_up"), "order_received")
    row = payment(client, row, received=True, **confirmed(row["data"]["spics"][0]))[0].json()["revision"]
    row = payment(client, row, received=False, spicPaid=False)[0].json()["revision"]
    assert not row["data"]["spics"][0]["paid"]
    assert row["data"]["spics"][0]["paidOn"] is None
    response, _ = write(client, "record", {"stage": "follow_up", "reason": "Order withdrawn"},
                        f"/api/records/{row['entityId']}/stage", row)
    assert response.status_code == 200, response.text
    row = response.json()["revision"]
    assert row["data"]["spic"] is None
    assert not row["data"]["spics"]
    assert not row["data"]["spicChecked"]


def test_concurrent_contact_change_is_fenced_when_order_terms_are_first_copied(client):
    if not hasattr(client.app.state.repo, "generation"):
        pytest.skip("Firestore transaction fencing test.")
    _, contact, row = setup(client)
    row = stage(client, row, "follow_up")
    repo = client.app.state.repo
    commit = repo.commit
    def racing_commit(revision, **kwargs):
        if revision["entityType"] == "record":
            commit({**contact, "id": uuid4().hex, "parents": [contact["id"]], "fingerprint": uuid4().hex,
                    "data": {**contact["data"], "spicPercentage": 9}})
        return commit(revision, **kwargs)
    with patch.object(repo, "commit", side_effect=racing_commit):
        response, _ = write(client, "record", {"stage": "order_received"},
                            f"/api/records/{row['entityId']}/stage", row)
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "spic_changed"
    assert client.get(f"/api/entities/record/{row['entityId']}").json()["revision"] == row


def test_each_recipient_is_required_and_phone_snapshot_is_retained_with_backup(client):
    account, first, row = setup(client)
    second = create(client, "contact", {
        "accountId": account["entityId"], "name": "Second installer", "phone": "LOCAL-DEMO-02",
        "spicPercentage": 3,
    })
    for target in ("follow_up", "order_received", "dispatched", "delivered"):
        row = stage(client, row, target)
    spics = row["data"]["spics"]
    assert {spic["contactId"] for spic in spics} == {first["entityId"], second["entityId"]}
    second_terms = next(spic for spic in spics if spic["contactId"] == second["entityId"])
    assert second_terms["contactPhone"] == "LOCAL-DEMO-02"
    confirmations = [{"contactId": spic["contactId"], "percentage": spic["percentage"], "paid": True}
                     for spic in spics]
    payment(client, row, expected=422, received=True, spicPayments=confirmations[:1])
    payment(client, row, expected=422, received=True, **confirmed(spics[0]))
    payment(client, row, expected=422, received=True, spicPayments=[confirmations[0], confirmations[0]])
    payment(client, row, expected=409, received=True, spicPayments=[
        *confirmations[:1], {**confirmations[1], "percentage": 99},
    ])
    payment(client, row, expected=409, received=True, spicPayments=[
        *confirmations[:1], {**confirmations[1], "contactId": uuid4().hex},
    ])
    assert client.get(f"/api/entities/record/{row['entityId']}").json()["revision"] == row
    response, _ = payment(client, row, spicPayments=confirmations[:1])
    row = response.json()["revision"]
    assert not row["data"]["paymentReceived"]
    assert sum(spic["paid"] for spic in row["data"]["spics"]) == 1
    response, _ = payment(client, row, received=True, spicPayments=confirmations[1:])
    row = response.json()["revision"]
    assert all(spic["paid"] for spic in row["data"]["spics"])
    assert row["data"]["stageDates"].get("closed")
    repo = client.app.state.repo
    revisions = repo.snapshot()[0] if hasattr(repo, "snapshot") else [
        raw for entity_id in repo.heads for raw in repo.read_history(entity_id)
    ]
    content, _ = archive(revisions, source="manual", operation_id=uuid4().hex, actor="local-demo",
                         control={"generation": getattr(repo, "generation", None), "sequence": 0})
    restored, _ = read_archive(content)
    assert next(raw for raw in restored if raw["id"] == row["id"])["data"]["spics"] == row["data"]["spics"]


def test_legacy_single_recipient_records_keep_their_original_obligation(client):
    account, _, row = setup(client)
    row = stage(client, stage(client, row, "follow_up"), "order_received")
    original_spic = row["data"]["spics"][0]
    old = {**row, "id": uuid4().hex, "parents": [row["id"]], "fingerprint": uuid4().hex,
           "data": {**{key: value for key, value in row["data"].items() if key != "spics"},
                    "spic": {key: value for key, value in original_spic.items() if key != "contactPhone"}}}
    client.app.state.repo.commit(old)
    create(client, "contact", {
        "accountId": account["entityId"], "name": "Future installer", "spicPercentage": 2,
    })
    terms = client.get(f"/api/records/{row['entityId']}/detail").json()["related"]["spics"]
    assert len(terms) == 1
    assert terms[0]["contactId"] == original_spic["contactId"]
    payment(client, old, expected=422, received=True)
    response, _ = payment(client, old, received=True, **confirmed(original_spic))
    saved = response.json()["revision"]
    assert len(saved["data"]["spics"]) == 1
    assert saved["data"]["spics"][0]["paid"]
    paid_legacy = {
        **saved, "id": uuid4().hex, "parents": [saved["id"]], "fingerprint": uuid4().hex,
        "data": {**{key: value for key, value in saved["data"].items() if key != "spics"},
                 "spic": saved["data"]["spics"][0]},
    }
    client.app.state.repo.commit(paid_legacy)
    terms = client.get(f"/api/records/{row['entityId']}/detail").json()["related"]["spics"]
    assert terms == saved["data"]["spics"]
