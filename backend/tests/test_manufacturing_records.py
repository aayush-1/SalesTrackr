from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from io import BytesIO
from unittest.mock import patch
from uuid import uuid4

import pytest
from pypdf import PdfReader

from backend.app.domain import today
from backend.app.manufacturing_storage import ManufacturingRepository
from backend.tests.test_manufacturing import app as app
from backend.tests.test_manufacturing import command, create, detail, remove_step, step


def record(client, identifier):
    response = client.get(f"/api/manufacturing/records/{identifier}")
    assert response.status_code == 200, response.text
    return response.json()


def job(client, product, body=None):
    preview = client.get(f"/api/manufacturing/records/preview/{product['id']}")
    assert preview.status_code == 200, preview.text
    response, sent = command(
        client,
        "/records",
        {
            "productId": product["id"],
            "sourceToken": preview.json()["sourceToken"],
            "notes": "Test job",
            "quantity": 1,
        },
        body=body,
    )
    assert response.status_code == 200, response.text
    return record(client, sent["id"])["record"], sent


def transition(client, current, action, step_id=None, **data):
    if action not in ("cancel", "undo", "quantity"):
        data["stepId"] = step_id or current["operations"][current["currentIndex"]]["id"]
    response, body = command(
        client,
        f"/records/{current['id']}/{action}",
        data,
        current["version"],
        current["id"],
    )
    return response, body


def apply(client, current, action, **data):
    response, _ = transition(client, current, action, **data)
    assert response.status_code == 200, response.text
    return record(client, current["id"])["record"]


@pytest.fixture
def process(app):
    client, settings = app
    product = create(client, "products", name="Transmission Gear", partNumber="GEAR-042")
    operation = create(client, "operations", name="Machining")
    steps = [step(client, product, operation) for _ in range(3)]
    company = create(client, "suppliers", name="Company A")
    contact = create(client, "contacts", name="Alex", supplierId=company["id"])
    other_company = create(client, "suppliers", name="Company B", relationship="internal")
    other_contact = create(client, "contacts", name="Blair", supplierId=other_company["id"])
    individual = create(client, "suppliers", name="Independent specialist", type="individual")
    for source in steps:
        response, _ = command(
            client,
            f"/steps/{source['id']}/assignments",
            {
                "supplierId": company["id"],
                "contactId": contact["id"],
            },
            source["version"],
        )
        assert response.status_code == 200
        current = next(s for s in detail(client, product)["steps"] if s["id"] == source["id"])
        response, _ = command(
            client,
            f"/steps/{source['id']}/assignments",
            {
                "supplierId": individual["id"],
            },
            current["version"],
        )
        assert response.status_code == 200
    return client, settings, product, company, contact, other_company, other_contact, individual


def test_creation_snapshots_independent_jobs_and_idempotent_numbers(process):
    client, _, product, company, contact, *_ = process
    first, sent = job(client, product)
    duplicate, _ = command(client, "/records", {}, body=sent)
    assert duplicate.status_code == 200
    second, _ = job(client, product)
    assert first["number"] == "MFG-00001"
    assert second["number"] == "MFG-00002"
    assert [s["status"] for s in first["operations"]] == ["ready", "pending", "pending"]
    assert first["currentSupplierId"] is None
    assert len({s["id"] for s in first["operations"]}) == 3
    first = apply(client, first, "assign", supplierId=company["id"], contactId=contact["id"])
    assert first["status"] == "in_progress"
    assert record(client, second["id"])["record"]["status"] == "ready"
    original = record(client, second["id"])["record"]
    source = detail(client, product)
    assert (
        command(
            client,
            f"/products/{product['id']}/reorder",
            {
                "stepIds": list(reversed(source["entity"]["stepIds"])),
            },
            source["entity"]["version"],
        )[0].status_code
        == 200
    )
    current = detail(client, product)["entity"]
    assert (
        command(
            client,
            f"/products/{product['id']}",
            {
                "name": "Renamed Product",
                "partNumber": "NEW-ID",
            },
            current["version"],
            product["id"],
            "PUT",
        )[0].status_code
        == 200
    )
    source_step = source["steps"][0]
    assert (
        command(
            client,
            f"/steps/{source_step['id']}",
            {
                "operationId": source_step["operationId"],
                "instructions": "New process instructions",
            },
            source_step["version"],
            source_step["id"],
            "PUT",
        )[0].status_code
        == 200
    )
    operation_id = source_step["operationId"]
    operation = client.get(f"/api/manufacturing/operations/{operation_id}").json()["entity"]
    assert (
        command(
            client,
            f"/operations/{operation_id}",
            {"name": "Renamed operation"},
            operation["version"],
            operation_id,
            "PUT",
        )[0].status_code
        == 200
    )
    assert record(client, second["id"])["record"] == original
    assert original["productPartNumber"] == "GEAR-042"
    assert original["operations"][0]["name"] == "Machining"
    assert client.get(f"/api/manufacturing/records/{first['id']}/history").json()["total"] == 2


def test_removed_operations_affect_only_new_jobs_and_deleted_masters_do_not_break_old_jobs(process):
    client, settings, product, company, _, other_company, *_ = process
    old, _ = job(client, product)
    for _ in old["operations"]:
        old = apply(client, old, "assign", supplierId=company["id"])
        old = apply(client, old, "complete")
    preview = client.get(f"/api/manufacturing/records/preview/{product['id']}").json()
    original = detail(client, product)
    first = original["steps"][0]
    remove_step(client, product, first)
    assert record(client, old["id"])["record"] == old
    assert record(client, old["id"])["removedSourceStep"] is None
    stale, _ = command(client, "/records", {
        "productId": product["id"], "sourceToken": preview["sourceToken"], "quantity": 1,
    })
    assert stale.status_code == 409
    new, _ = job(client, product)
    assert [s["sourceStepId"] for s in new["operations"]] == original["entity"]["stepIds"][1:]
    new = apply(client, new, "cancel", reason="No longer required")
    for source in original["steps"][1:]:
        remove_step(client, product, source)
    operation = original["operations"][0]
    deleted, _ = command(
        client, f"/operations/{operation['id']}/delete", {}, operation["version"], operation["id"],
    )
    assert deleted.status_code == 200
    old = apply(
        client, old, "undo", stepId=old["operations"][-1]["id"], reason="Correct last completion",
    )
    retained = record(client, old["id"])["removedSourceStep"]
    added, _ = command(
        client, f"/steps/{retained['id']}/assignments",
        {"supplierId": other_company["id"]}, retained["version"],
    )
    assert added.status_code == 200
    old = apply(client, old, "reassign", supplierId=other_company["id"], reason="Workshop changed")
    old = apply(client, old, "complete")
    assert old["status"] == "completed"
    assert len(old["operations"]) == 3
    assert len(record(client, new["id"])["record"]["operations"]) == 2
    ManufacturingRepository(settings).snapshot()


def test_removal_waits_for_every_unfinished_record_that_contains_the_step(process):
    client, _, product, company, *_ = process
    ready, _ = job(client, product)
    working, _ = job(client, product)
    working = apply(client, working, "assign", supplierId=company["id"])
    current = detail(client, product)
    source = current["steps"][0]
    endpoint = f"/products/{product['id']}/steps/{source['id']}"
    check = client.get(f"/api/manufacturing{endpoint}/removal-check").json()
    assert check["recordCount"] == 2
    assert {row["status"] for row in check["records"]} == {"ready", "in_progress"}
    blocked, _ = command(client, endpoint + "/remove", {}, current["entity"]["version"], source["id"])
    assert blocked.status_code == 409
    assert blocked.json()["error"]["code"] == "operation_in_progress"
    assert all(row["number"] in blocked.text for row in (ready, working))
    assert detail(client, product) == current
    added = step(client, product, {"id": source["operationId"]})
    remove_step(client, product, added)
    ready = apply(client, ready, "cancel", reason="Not required")
    working = apply(client, working, "complete")
    assert client.get(f"/api/manufacturing{endpoint}/removal-check").json()["recordCount"] == 1
    assert command(
        client, endpoint + "/remove", {}, detail(client, product)["entity"]["version"], source["id"],
    )[0].status_code == 409
    for _ in range(2):
        working = apply(client, working, "assign", supplierId=company["id"])
        working = apply(client, working, "complete")
    assert client.get(f"/api/manufacturing{endpoint}/removal-check").json()["recordCount"] == 0
    remove_step(client, product, source)


def test_record_creation_racing_with_removal_cannot_bypass_the_unfinished_record_guard(process):
    client, settings, product, *_ = process
    current = detail(client, product)
    source = current["steps"][0]
    preview = client.get(f"/api/manufacturing/records/preview/{product['id']}").json()
    with ThreadPoolExecutor(max_workers=2) as pool:
        creating = pool.submit(
            command, client, "/records",
            {"productId": product["id"], "sourceToken": preview["sourceToken"], "quantity": 1},
        )
        removing = pool.submit(
            command, client, f"/products/{product['id']}/steps/{source['id']}/remove",
            {}, current["entity"]["version"], source["id"],
        )
        statuses = creating.result()[0].status_code, removing.result()[0].status_code
    assert statuses in ((200, 409), (409, 200))
    repo = ManufacturingRepository(settings)
    assert bool(repo.removal_blockers(product["id"], source["id"])) == (statuses[0] == 200)
    assert (source["id"] in detail(client, product)["entity"]["stepIds"]) == (statuses[0] == 200)
    repo.snapshot()


def test_removal_check_limits_displayed_records_without_ignoring_other_blockers(app):
    client, _ = app
    product = create(client, "products", name="Busy part")
    operation = create(client, "operations", name="Cut")
    source = step(client, product, operation)
    records = [job(client, product)[0] for _ in range(11)]
    endpoint = f"/products/{product['id']}/steps/{source['id']}"
    check = client.get(f"/api/manufacturing{endpoint}/removal-check").json()
    assert check["recordCount"] == 11
    assert [row["id"] for row in check["records"]] == [row["id"] for row in records[:10]]
    for current in records[:10]:
        apply(client, current, "cancel", reason="No longer required")
    check = client.get(f"/api/manufacturing{endpoint}/removal-check").json()
    assert check["recordCount"] == 1 and check["records"][0]["id"] == records[-1]["id"]
    blocked, _ = command(
        client, endpoint + "/remove", {}, detail(client, product)["entity"]["version"], source["id"],
    )
    assert blocked.status_code == 409 and records[-1]["number"] in blocked.text
    apply(client, records[-1], "cancel", reason="No longer required")
    remove_step(client, product, source)


def test_supplier_work_lists_only_actual_current_assignments_with_search_and_pagination(process):
    client, _, product, company, contact, _, _, individual = process
    first, _ = job(client, product)
    first = apply(client, first, "assign", supplierId=company["id"], contactId=contact["id"])
    second, _ = job(client, product)
    second = apply(client, second, "assign", supplierId=individual["id"])
    job(client, product)
    endpoint = "/api/manufacturing/records/supplier-work"
    result = client.get(endpoint).json()
    assert result["total"] == result["supplierCount"] == 2
    assert result["jobCount"] == 2
    assert [row["id"] for row in result["items"]] == [company["id"], individual["id"]]
    current = client.get(endpoint, params={"supplierId": company["id"]}).json()
    assert current["supplierName"] == company["name"]
    assert current["items"][0]["id"] == first["id"]
    assert current["items"][0]["currentOperationName"] == "Machining"
    assert current["items"][0]["productPartNumber"] == "GEAR-042"
    assert client.get(endpoint, params={"offset": 1, "limit": 1}).json()["items"][0]["id"] == individual["id"]
    for term, expected in [
        ("company a", [company["id"]]), ("alex", [company["id"]]),
        ("gear-042", [company["id"], individual["id"]]),
        ("machining", [company["id"], individual["id"]]), ("missing", []),
    ]:
        found = client.get(endpoint, params={"search": term}).json()
        assert [row["id"] for row in found["items"]] == expected
    first = apply(client, first, "complete")
    assert first["status"] == "ready"
    assert client.get(endpoint).json()["items"][0]["id"] == individual["id"]
    assert client.get(endpoint, params={"supplierId": company["id"]}).json()["total"] == 0
    second = apply(client, second, "cancel", reason="No longer active")
    assert client.get(endpoint).json()["total"] == 0
    for _ in range(2):
        first = apply(client, first, "assign", supplierId=company["id"])
        first = apply(client, first, "complete")
    assert first["status"] == "completed"
    assert client.get(endpoint).json()["items"] == []


def test_supplier_work_groups_before_pagination_and_opens_all_current_supplier_jobs(process):
    client, _, product, company, contact, _, _, individual = process
    first, _ = job(client, product)
    first = apply(client, first, "assign", supplierId=company["id"], contactId=contact["id"])
    other = create(client, "products", name="Second part", partNumber="SECOND-01")
    operation_id = detail(client, product)["steps"][0]["operationId"]
    source = step(client, other, {"id": operation_id})
    response, _ = command(
        client, f"/steps/{source['id']}/assignments", {"supplierId": company["id"]}, source["version"],
    )
    assert response.status_code == 200
    assigned = [first]
    for _ in range(2):
        current, _ = job(client, other)
        assigned.append(apply(client, current, "assign", supplierId=company["id"]))
    unrelated, _ = job(client, product)
    apply(client, unrelated, "assign", supplierId=individual["id"])
    endpoint = "/api/manufacturing/records/supplier-work"
    result = client.get(endpoint, params={"limit": 1}).json()
    assert result["total"] == result["supplierCount"] == 2 and result["jobCount"] == 4
    assert result["items"] == [{
        "id": company["id"], "name": company["name"], "jobCount": 3, "productCount": 2,
    }]
    following = client.get(endpoint, params={"offset": 1, "limit": 1}).json()
    assert following["items"][0]["id"] == individual["id"]
    found = client.get(endpoint, params={"search": "SECOND-01"}).json()
    assert found["total"] == 1 and found["items"][0]["jobCount"] == 3
    pages = [
        client.get(endpoint, params={"supplierId": company["id"], "offset": offset, "limit": 1}).json()
        for offset in range(3)
    ]
    assert all(page["total"] == 3 for page in pages)
    assert {page["items"][0]["id"] for page in pages} == {row["id"] for row in assigned}
    response = client.get(f"{endpoint}/pdf", params={"search": "SECOND-01", "limit": 1, "offset": 1})
    assert response.status_code == 200 and response.headers["content-type"] == "application/pdf"
    assert response.headers["content-disposition"] == 'attachment; filename="supplier-work.pdf"'
    text = PdfReader(BytesIO(response.content)).pages[0].extract_text()
    assert "Company A" in text and "Jobs: 3" in text and "Products: 2" in text
    assert "Alex" in text and "GEAR-042" in text and "Machining" in text
    assert all(row["number"] in text for row in assigned)
    assert unrelated["number"] not in text and individual["name"] not in text


def test_supplier_work_pdf_contacts_scope_limits_and_snapshot(process):
    from backend.app.parts_pdf import supplier_work_pdf

    client, settings, product, company, _, _, _, individual = process
    person = create(client, "contacts", name="Lee & Co", supplierId=company["id"],
                    designation="Foreman", email="lee@example.com", phone="1234567890")
    endpoint = "/api/manufacturing/records/supplier-work/pdf"

    def report(**params):
        response = client.get(endpoint, params=params)
        assert response.status_code == 200, response.text if response.status_code != 200 else ""
        return PdfReader(BytesIO(response.content)).pages[0].extract_text()

    first, _ = job(client, product)
    assert "No supplier work in progress" in report()
    first = apply(client, first, "assign", supplierId=company["id"], contactId=person["id"])
    other, _ = job(client, product)
    apply(client, other, "assign", supplierId=individual["id"])
    text = report()
    assert "Suppliers: 2" in text and "Jobs in progress: 2" in text
    assert text.index(company["name"]) < text.index(first["number"]) < text.index(individual["name"])
    for label in ("Job", "Product", "Part number", "Qty", "Current operation", "Contact details"):
        assert text.splitlines().count(label) == 1
    assert "No contact assigned" in text
    text = report(supplierId=company["id"])
    assert all(person[field] in text for field in ("name", "designation", "email", "phone"))
    assert other["number"] not in text
    with patch("backend.app.parts_pdf.MAX_REPORT_ROWS", 1):
        assert client.get(endpoint).status_code == 413
        assert first["number"] in report(search="Lee")
    repo = ManufacturingRepository(settings)

    def changed(*args):
        content = supplier_work_pdf(*args)
        apply(client, first, "complete")
        return content

    with patch("backend.app.parts_pdf.supplier_work_pdf", side_effect=changed):
        assert client.get(endpoint).status_code == 409
    assert first["number"] not in report()
    repo.workspace.update({"maintenance": {"operation": "restore"}})
    assert client.get(endpoint).status_code == 503


def test_supplier_work_pdf_shares_columns_across_groups_and_page_breaks():
    from backend.app.parts_pdf import supplier_work_pdf

    suppliers = [
        {"id": identifier, "name": f"Workshop {identifier}", "jobCount": 40, "productCount": 1}
        for identifier in ("A", "B")
    ]
    jobs = {
        supplier["id"]: [
            {
                "number": f"MFG-{supplier['id']}-{index:03}",
                "productName": f"Gear {supplier['id']}", "productPartNumber": f"{supplier['id']}-042",
                "quantity": 12, "currentOperationName": "Machining", "assignment": {},
            }
            for index in range(40)
        ]
        for supplier in suppliers
    }
    pages = PdfReader(BytesIO(supplier_work_pdf(suppliers, jobs, ""))).pages
    assert len(pages) > 1
    texts = [page.extract_text() for page in pages]
    for text in texts:
        for label in ("Job", "Product", "Part number", "Qty", "Current operation", "Contact details"):
            assert text.splitlines().count(label) == 1
    text = "\n".join(texts)
    for supplier in suppliers:
        assert text.count(supplier["name"]) == 1
        for row in jobs[supplier["id"]]:
            assert text.count(row["number"]) == 1


def test_creation_rejects_empty_and_changed_preview_but_not_unrelated_changes(process):
    client, _, product, *_ = process
    empty = create(client, "products", name="No operations")
    assert client.get(f"/api/manufacturing/records/preview/{empty['id']}").status_code == 422
    preview = client.get(f"/api/manufacturing/records/preview/{product['id']}").json()
    create(client, "products", name="Unrelated edit")
    response, _ = command(
        client, "/records", {"productId": product["id"], "sourceToken": preview["sourceToken"], "quantity": 1}
    )
    assert response.status_code == 200
    current = detail(client, product)["steps"][0]
    assert (
        command(
            client,
            f"/steps/{current['id']}",
            {
                "operationId": current["operationId"],
                "instructions": "Changed after preview",
            },
            current["version"],
            current["id"],
            "PUT",
        )[0].status_code
        == 200
    )
    stale, _ = command(
        client, "/records", {"productId": product["id"], "sourceToken": preview["sourceToken"], "quantity": 1}
    )
    assert stale.status_code == 409
    assert client.get("/api/manufacturing/records?view=all").json()["total"] == 1


def test_sequential_work_and_actual_date_rules(process):
    client, _, product, company, contact, _, wrong_contact, individual = process
    current, _ = job(client, product)
    assert transition(client, current, "complete")[0].status_code == 409
    assert (
        transition(
            client, current, "assign", step_id=current["operations"][1]["id"], supplierId=company["id"]
        )[0].status_code
        == 409
    )
    assert (
        transition(client, current, "assign", supplierId=company["id"], contactId=wrong_contact["id"])[
            0
        ].status_code
        == 422
    )
    assert (
        transition(client, current, "assign", supplierId=individual["id"], contactId=contact["id"])[
            0
        ].status_code
        == 422
    )
    future = (today() + timedelta(days=1)).isoformat()
    assert (
        transition(client, current, "assign", supplierId=company["id"], occurredOn=future)[0].status_code
        == 422
    )
    assigned_on = (today() - timedelta(days=2)).isoformat()
    current = apply(
        client, current, "assign", supplierId=company["id"], contactId=contact["id"], occurredOn=assigned_on
    )
    assert current["currentContactName"] == "Alex"
    assert (
        transition(client, current, "complete", occurredOn=(today() - timedelta(days=3)).isoformat())[
            0
        ].status_code
        == 422
    )
    current = apply(client, current, "complete", occurredOn=(today() - timedelta(days=1)).isoformat())
    assert current["status"] == "ready"
    assert current["completedCount"] == 1
    assert current["currentSupplierId"] is None
    assert (
        transition(client, current, "assign", supplierId=company["id"], occurredOn=assigned_on)[0].status_code
        == 422
    )
    for _ in range(2):
        current = apply(client, current, "assign", supplierId=individual["id"])
        current = apply(client, current, "complete")
    assert current["status"] == "completed"
    assert current["currentIndex"] is None
    assert current["completedCount"] == current["stepCount"] == 3
    assert client.get("/api/manufacturing/records").json()["total"] == 0
    assert (
        transition(client, current, "complete", step_id=current["operations"][-1]["id"])[0].status_code == 409
    )


def test_live_link_choices_and_current_work_survive_unlink(process):
    client, _, product, company, contact, other, other_contact, _ = process
    current, _ = job(client, product)
    assert transition(client, current, "assign", supplierId=other["id"])[0].status_code == 409
    source = detail(client, product)["steps"][0]
    linked, link = command(
        client,
        f"/steps/{source['id']}/assignments",
        {
            "supplierId": other["id"],
            "contactId": other_contact["id"],
        },
        source["version"],
    )
    assert linked.status_code == 200
    assert other["id"] in [c["supplier"]["id"] for c in record(client, current["id"])["eligibleSuppliers"]]
    current = apply(client, current, "assign", supplierId=company["id"], contactId=contact["id"])
    current = apply(
        client,
        current,
        "reassign",
        supplierId=other["id"],
        contactId=other_contact["id"],
        reason="Use the in-house workshop",
    )
    source = detail(client, product)["steps"][0]
    assert (
        command(
            client,
            f"/steps/{source['id']}/assignments/{link['id']}/remove",
            {},
            source["version"],
            link["id"],
        )[0].status_code
        == 200
    )
    assert other["id"] not in [
        c["supplier"]["id"] for c in record(client, current["id"])["eligibleSuppliers"]
    ]
    assert record(client, current["id"])["record"]["currentSupplierName"] == other["name"]
    assert (
        transition(client, current, "reassign", supplierId=other["id"], reason="Removed link")[0].status_code
        == 409
    )
    assert apply(client, current, "complete")["completedCount"] == 1


def test_empty_supplier_pool_can_be_linked_after_creation(app):
    client, _ = app
    product = create(client, "products", name="New process")
    operation = create(client, "operations", name="Cut")
    source = step(client, product, operation)
    current, _ = job(client, product)
    assert record(client, current["id"])["eligibleSuppliers"] == []
    supplier = create(client, "suppliers", name="Workshop")
    assert (
        command(
            client, f"/steps/{source['id']}/assignments", {"supplierId": supplier["id"]}, source["version"]
        )[0].status_code
        == 200
    )
    assert len(record(client, current["id"])["eligibleSuppliers"]) == 1
    assert apply(client, current, "assign", supplierId=supplier["id"])["status"] == "in_progress"


def test_reassignment_undo_cancellation_and_immutable_history(process):
    client, _, product, company, _, _, _, individual = process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=company["id"])
    assert (
        transition(client, current, "reassign", supplierId=individual["id"], reason=" ")[0].status_code == 422
    )
    current = apply(client, current, "reassign", supplierId=individual["id"], reason="Move to specialist")
    first_step_id = current["operations"][0]["id"]
    current = apply(client, current, "complete", note="Checked dimensions")
    current = apply(client, current, "undo", stepId=first_step_id, reason="Completion entered by mistake")
    assert current["completedCount"] == 0
    assert current["operations"][0]["assignment"]["supplierId"] == individual["id"]
    assert current["operations"][1]["status"] == "pending"
    current = apply(client, current, "complete")
    current = apply(client, current, "assign", supplierId=company["id"])
    assert transition(client, current, "undo", stepId=first_step_id, reason="Too late")[0].status_code == 409
    assert transition(client, current, "cancel", reason=" ")[0].status_code == 422
    current = apply(client, current, "cancel", reason="Customer requirement withdrawn")
    assert current["status"] == "cancelled"
    assert current["operations"][1]["status"] == "cancelled"
    assert transition(client, current, "complete")[0].status_code == 409
    assert transition(client, current, "undo", stepId=first_step_id, reason="Cancelled")[0].status_code == 409
    history = client.get(f"/api/manufacturing/records/{current['id']}/history").json()
    assert history["total"] == 8
    assert [e["sequence"] for e in history["items"]] == list(range(8, 0, -1))
    reassignment = next(e for e in history["items"] if e["action"] == "reassign")
    assert reassignment["previousAssignment"]["supplierName"] == company["name"]
    assert reassignment["assignment"]["supplierName"] == individual["name"]
    first_completion = next(e for e in history["items"] if e.get("note") == "Checked dimensions")
    assert first_completion["action"] == "complete"
    second_page = client.get(f"/api/manufacturing/records/{current['id']}/history?offset=2&limit=2").json()
    assert [e["sequence"] for e in second_page["items"]] == [6, 5]


def test_final_completion_can_reopen_only_the_last_step(process):
    client, _, product, company, *_ = process
    current, _ = job(client, product)
    for _ in range(3):
        current = apply(client, current, "assign", supplierId=company["id"])
        current = apply(client, current, "complete")
    assert transition(client, current, "cancel", reason="Already complete")[0].status_code == 409
    assert (
        transition(client, current, "undo", stepId=current["operations"][0]["id"], reason="Not the last one")[
            0
        ].status_code
        == 409
    )
    current = apply(
        client, current, "undo", stepId=current["operations"][-1]["id"], reason="Recheck last step"
    )
    assert current["status"] == "in_progress"
    assert current["completedCount"] == 2
    assert current["completedOn"] is None


def test_concurrent_and_retried_completion_is_exactly_once(process):
    client, _, product, company, *_ = process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=company["id"])
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: transition(client, current, "complete"), range(2)))
    assert sorted(response.status_code for response, _ in results) == [200, 409]
    success = next(body for response, body in results if response.status_code == 200)
    assert command(client, f"/records/{current['id']}/complete", {}, body=success)[0].status_code == 200
    stored = record(client, current["id"])["record"]
    assert stored["completedCount"] == 1
    assert stored["currentIndex"] == 1
    assert client.get(f"/api/manufacturing/records/{current['id']}/history").json()["total"] == 3
    success["data"]["note"] = "Different retry"
    assert command(client, f"/records/{current['id']}/complete", {}, body=success)[0].status_code == 409


def test_record_queries_counts_filters_search_and_pagination(process):
    client, _, product, company, *_ = process
    waiting, _ = job(client, product)
    running, _ = job(client, product)
    running = apply(client, running, "assign", supplierId=company["id"])
    cancelled, _ = job(client, product)
    apply(client, cancelled, "cancel", reason="Sample cancellation")
    assert client.get("/api/manufacturing/records/summary").json()["counts"] == {
        "ready": 1,
        "in_progress": 1,
        "completed": 0,
        "cancelled": 1,
        "active": 2,
        "all": 3,
    }
    assert client.get("/api/manufacturing/records").json()["total"] == 2
    assert client.get("/api/manufacturing/records?view=all&search=gEaR-042").json()["total"] == 3
    assert client.get(f"/api/manufacturing/records?view=all&search={waiting['number']}").json()["total"] == 1
    assert client.get("/api/manufacturing/records?search=does-not-exist").json()["total"] == 0
    filtered = client.get(
        "/api/manufacturing/records",
        params={
            "view": "active",
            "productId": product["id"],
            "supplierId": company["id"],
            "operationId": running["currentOperationId"],
            "search": "Transmission",
        },
    ).json()
    assert filtered["total"] == 1 and filtered["items"][0]["id"] == running["id"]
    assert "operations" not in filtered["items"][0]
    pages = [client.get(f"/api/manufacturing/records?view=all&limit=1&offset={n}").json() for n in range(3)]
    assert all(page["total"] == 3 for page in pages)
    assert len({page["items"][0]["id"] for page in pages}) == 3


def test_record_commands_preserve_workspace_fences_and_route_identifiers(process):
    client, _, product, company, *_ = process
    current, _ = job(client, product)
    response, body = transition(client, current, "assign", supplierId=company["id"])
    assert response.status_code == 200
    body["id"] = uuid4().hex
    assert command(client, f"/records/{current['id']}/complete", {}, body=body)[0].status_code == 422
    assert (
        command(
            client,
            f"/records/{current['id']}/complete",
            {},
            entity_id=current["id"],
            headers={
                "X-SalesTrackr-Request": "1",
            },
        )[0].status_code
        == 409
    )


def test_assignment_labels_stay_frozen_and_reassignment_dates_stay_sequential(process):
    client, _, product, company, contact, _, _, individual = process
    current, _ = job(client, product)
    original_date = (today() - timedelta(days=4)).isoformat()
    current = apply(
        client,
        current,
        "assign",
        supplierId=company["id"],
        contactId=contact["id"],
        occurredOn=original_date,
    )
    assert (
        command(
            client,
            f"/suppliers/{company['id']}",
            {"name": "Renamed company"},
            company["version"],
            company["id"],
            "PUT",
        )[0].status_code
        == 200
    )
    assert (
        command(
            client,
            f"/contacts/{contact['id']}",
            {
                "name": "Renamed contact",
                "supplierId": company["id"],
            },
            contact["version"],
            contact["id"],
            "PUT",
        )[0].status_code
        == 200
    )
    actual = record(client, current["id"])["record"]["operations"][0]["assignment"]
    assert actual["supplierName"] == "Company A" and actual["contact"]["name"] == "Alex"
    assert (
        transition(
            client,
            current,
            "reassign",
            supplierId=company["id"],
            contactId=contact["id"],
            reason="Same responsibility",
        )[0].status_code
        == 422
    )
    assert (
        transition(
            client,
            current,
            "reassign",
            supplierId=individual["id"],
            reason="Move work",
            occurredOn=(today() - timedelta(days=5)).isoformat(),
        )[0].status_code
        == 422
    )
    current = apply(
        client,
        current,
        "reassign",
        supplierId=individual["id"],
        reason="Move work",
        occurredOn=(today() - timedelta(days=2)).isoformat(),
    )
    assert transition(client, current, "complete", occurredOn=original_date)[0].status_code == 422
    history = client.get(f"/api/manufacturing/records/{current['id']}/history").json()["items"]
    assert history[0]["previousAssignment"]["contact"]["name"] == "Alex"
    assert history[1]["assignment"]["supplierName"] == "Company A"


def test_unavailable_source_step_does_not_substitute_another_occurrence_or_block_completion(process):
    client, settings, product, company, *_ = process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=company["id"])
    repo = ManufacturingRepository(settings)
    repo.ref("steps", current["operations"][0]["sourceStepId"]).delete()
    view = record(client, current["id"])
    assert view["eligibleSuppliers"] == []
    assert "source Product operation is unavailable" in view["eligibilityError"]
    assert apply(client, current, "complete")["completedCount"] == 1
    view = record(client, current["id"])
    assert len(view["eligibleSuppliers"]) == 2
    assert view["record"]["currentIndex"] == 1


def test_snapshot_step_and_document_bounds_are_validated_before_creation(process):
    client, settings, product, *_ = process
    repo = ManufacturingRepository(settings)
    first = detail(client, product)["steps"][0]
    step_ids = [uuid4().hex for _ in range(101)]
    repo.ref("products", product["id"]).update({"stepIds": step_ids})
    assert client.get(f"/api/manufacturing/records/preview/{product['id']}").status_code == 422
    batch = repo.client.batch()
    for step_id in step_ids[:100]:
        batch.set(repo.ref("steps", step_id), {**first, "id": step_id, "instructions": "x" * 10000})
    batch.update(repo.ref("products", product["id"]), {"stepIds": step_ids[:100]})
    batch.commit()
    response = client.get(f"/api/manufacturing/records/preview/{product['id']}")
    assert response.status_code == 422 and "too large" in response.json()["error"]["message"]
    assert client.get("/api/manufacturing/records?view=all").json()["total"] == 0
