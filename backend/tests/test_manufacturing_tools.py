import io
import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from uuid import uuid4

import pytest

from backend.app.domain import Problem
from backend.app.manufacturing_backups import archive, checked_data, read_archive
from backend.app.manufacturing_storage import ManufacturingRepository
from backend.app.storage import digest
from backend.tests.test_manufacturing import app as app
from backend.tests.test_manufacturing import command, create, detail, step
from backend.tests.test_manufacturing_backups import backup, inspect, restore
from backend.tests.test_manufacturing_records import apply, job, record, transition


def inventory(client, **params):
    response = client.get("/api/manufacturing/tools", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def tool(client, code, category="gauge"):
    response, sent = command(client, "/tools", {
        "code": code, "name": f"Test {code}", "category": category,
        "specifications": "Drawing 42; 25 mm +/- 0.01 mm",
    })
    assert response.status_code == 200, response.text
    return next(row for row in inventory(client)["items"] if row["id"] == sent["id"])


@pytest.fixture
def tooling_process(app):
    client, settings = app
    tools = [tool(client, "G-001"), tool(client, "G-002"), tool(client, "F-001", "fixture"),
             tool(client, "D-001", "die"), tool(client, "T-001", "other")]
    product = create(client, "products", name="Tooling gear", partNumber="GEAR-T")
    operation = create(client, "operations", name="Finish machining")
    source = step(client, product, operation)
    response, _ = command(client, f"/steps/{source['id']}", {
        "operationId": operation["id"], "toolIds": [row["id"] for row in tools],
    }, source["version"], source["id"], "PUT")
    assert response.status_code == 200
    vendors = [create(client, "suppliers", name=f"Tooling shop {letter}") for letter in ("A", "B")]
    for vendor in vendors:
        source = detail(client, product)["steps"][0]
        response, _ = command(client, f"/steps/{source['id']}/assignments", {
            "supplierId": vendor["id"],
        }, source["version"])
        assert response.status_code == 200
    return client, settings, product, tools, vendors


def test_inventory_ids_filters_and_edits(tooling_process):
    client, _, _, tools, _ = tooling_process
    view = inventory(client)
    assert view["counts"] == {
        "total": 5, "available": 5, "withVendor": 0, "gauge": 2, "fixture": 1, "die": 1, "other": 1,
    }
    assert inventory(client, category="gauge", limit=1, offset=1)["total"] == 2
    assert inventory(client, category="fixture")["items"][0]["code"] == "F-001"
    assert inventory(client, category="die")["items"] == [tools[3]]
    assert inventory(client, category="die", location="available", search="D-001")["total"] == 1
    assert inventory(client, search="25 mm")["total"] == len(tools)
    duplicate, _ = command(client, "/tools", {"code": "g-001", "name": "Duplicate", "category": "other"})
    assert duplicate.status_code == 409
    invalid, _ = command(client, "/tools", {"code": "X", "name": "Bad", "category": "untracked"})
    assert invalid.status_code == 422
    current = tools[0]
    fields = {key: current[key] for key in ("code", "name", "category", "specifications")}
    renamed, _ = command(client, f"/tools/{current['id']}", {
        **fields, "code": "different",
    }, current["version"], current["id"], "PUT")
    assert renamed.status_code == 422
    edited, _ = command(client, f"/tools/{current['id']}", {
        **fields, "name": "Renamed gauge",
    }, current["version"], current["id"], "PUT")
    assert edited.status_code == 200


def test_requirements_are_optional_validated_and_copied_to_each_job(tooling_process):
    client, settings, product, tools, _ = tooling_process
    original, _ = job(client, product)
    copied = original["operations"][0]["tooling"]
    assert [row["id"] for row in copied] == [row["id"] for row in tools]
    source = detail(client, product)["steps"][0]
    for ids in ([tools[0]["id"], tools[0]["id"]], [uuid4().hex]):
        invalid, _ = command(client, f"/steps/{source['id']}", {
            "operationId": source["operationId"], "toolIds": ids,
        }, source["version"], source["id"], "PUT")
        assert invalid.status_code in (404, 422)
    edited, _ = command(client, f"/steps/{source['id']}", {
        "operationId": source["operationId"], "toolIds": [],
    }, source["version"], source["id"], "PUT")
    assert edited.status_code == 200
    new, _ = job(client, product)
    assert not new["operations"][0].get("tooling")
    assert record(client, original["id"])["record"]["operations"][0]["tooling"] == copied
    ManufacturingRepository(settings).snapshot()


def test_issue_handover_pickup_and_undo_reset_tool_custody(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    ids = [row["id"] for row in tools]
    current, _ = job(client, product)
    issued, sent = transition(client, current, "assign", supplierId=vendors[0]["id"])
    assert issued.status_code == 200
    current = record(client, current["id"])["record"]
    held = inventory(client)
    assert held["counts"]["withVendor"] == len(tools)
    assert inventory(client, search="Tooling shop A", location="vendor")["total"] == len(tools)
    assert inventory(client, category="die", location="vendor")["items"][0]["checkout"][
        "recordId"
    ] == current["id"]
    assert all(row["checkout"]["recordId"] == current["id"] for row in held["items"])
    assert command(client, f"/records/{current['id']}/assign", {}, body=sent)[0].status_code == 200
    assert inventory(client) == held
    locked = held["items"][0]
    response, _ = command(client, f"/tools/{locked['id']}", {
        key: locked[key] for key in ("code", "name", "category", "specifications")
    }, locked["version"], locked["id"], "PUT")
    assert response.status_code == 409
    for action, data in (
        ("complete", {}), ("complete", {"collectedToolIds": ids[:-1]}),
        ("complete", {"collectedToolIds": [*ids, ids[0]]}),
        ("cancel", {"reason": "Stop"}),
        ("reassign", {"supplierId": vendors[1]["id"], "reason": "Move shops"}),
    ):
        assert transition(client, current, action, **data)[0].status_code == 422
        assert record(client, current["id"])["record"] == current
        assert inventory(client) == held
    current = apply(client, current, "reassign", supplierId=vendors[1]["id"],
                    reason="Move shops", transferredToolIds=ids)
    assert inventory(client, search="Tooling shop B")["total"] == len(tools)
    done, completion = transition(client, current, "complete", collectedToolIds=ids)
    assert done.status_code == 200
    current = record(client, current["id"])["record"]
    assert current["status"] == "completed"
    assert set(current["operations"][0]["returnedToolIds"]) == set(ids)
    returned = inventory(client)
    assert returned["counts"]["available"] == len(tools)
    assert command(client, f"/records/{current['id']}/complete", {}, body=completion)[0].status_code == 200
    assert inventory(client) == returned
    undone, undo_body = transition(
        client, current, "undo", stepId=current["operations"][0]["id"], reason="Fix date",
    )
    assert undone.status_code == 200
    current = record(client, current["id"])["record"]
    assert current["status"] == "in_progress"
    assert current["operations"][0]["returnedToolIds"] == []
    reissued = inventory(client)
    assert reissued["counts"]["available"] == 0
    assert all(row["checkout"]["supplierId"] == vendors[1]["id"] for row in reissued["items"])
    assert command(client, f"/records/{current['id']}/undo", {}, body=undo_body)[0].status_code == 200
    assert inventory(client) == reissued
    assert detail(client, product)["entity"]["stockQuantity"] == 1000
    for confirmed in ([], ids[:-1], [*ids, ids[0]]):
        rejected, _ = transition(client, current, "complete", collectedToolIds=confirmed)
        assert rejected.status_code == 422
        assert record(client, current["id"])["record"] == current
        assert inventory(client) == reissued
    ManufacturingRepository(settings).snapshot()
    current = apply(client, current, "complete", collectedToolIds=ids)
    assert detail(client, product)["entity"]["stockQuantity"] == 1001
    second, _ = job(client, product)
    second = apply(client, second, "assign", supplierId=vendors[0]["id"])
    second = apply(client, second, "cancel", reason="Stop job and recover tools", collectedToolIds=ids)
    assert second["status"] == "cancelled"
    assert inventory(client)["counts"]["available"] == len(tools)
    events = client.get(f"/api/manufacturing/records/{current['id']}/history").json()["items"]
    assert any(event.get("collectedToolIds") == ids for event in events)
    assert sum(event["action"] == "undo" for event in events) == 1
    ManufacturingRepository(settings).snapshot()


def test_undo_of_an_earlier_operation_resets_only_that_steps_tools(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    ids = [row["id"] for row in tools]
    source = detail(client, product)["steps"][0]
    step(client, product, {"id": source["operationId"]})
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=ids)
    assert current["status"] == "ready"
    current = apply(client, current, "undo", stepId=current["operations"][0]["id"], reason="Rework needed")
    assert current["currentIndex"] == 0
    assert [row["status"] for row in current["operations"]] == ["in_progress", "pending"]
    assert current["operations"][0]["returnedToolIds"] == []
    assert inventory(client)["counts"]["withVendor"] == len(tools)
    assert transition(client, current, "cancel", reason="Stop rework")[0].status_code == 422
    apply(client, current, "cancel", reason="Stop rework", collectedToolIds=ids)
    assert inventory(client)["counts"]["available"] == len(tools)
    ManufacturingRepository(settings).snapshot()


def test_undo_cannot_take_back_a_tool_already_issued_to_another_job(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=[row["id"] for row in tools])
    source = detail(client, product)["steps"][0]
    response, _ = command(client, f"/steps/{source['id']}", {
        "operationId": source["operationId"], "toolIds": [tools[-1]["id"]],
    }, source["version"], source["id"], "PUT")
    assert response.status_code == 200
    second, _ = job(client, product)
    apply(client, second, "assign", supplierId=vendors[1]["id"])
    before, _ = ManufacturingRepository(settings).snapshot()
    rejected, _ = transition(client, current, "undo", stepId=current["operations"][0]["id"],
                             reason="Reopen work")
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "tool_unavailable"
    assert "reopening" in rejected.json()["error"]["message"]
    assert ManufacturingRepository(settings).snapshot()[0] == before


def test_failed_stock_undo_does_not_reissue_any_tools(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=[row["id"] for row in tools])
    product = detail(client, product)["entity"]
    adjusted, _ = command(client, f"/products/{product['id']}/stock", {
        "stockQuantity": 0, "minimumStockQuantity": 0, "reason": "Finished stock was consumed",
    }, product["version"], product["id"])
    assert adjusted.status_code == 200
    before, _ = ManufacturingRepository(settings).snapshot()
    rejected, _ = transition(client, current, "undo", stepId=current["operations"][0]["id"],
                             reason="Completion was incorrect")
    assert rejected.status_code == 409
    assert ManufacturingRepository(settings).snapshot()[0] == before


def test_undo_racing_with_another_assignment_has_only_one_tool_holder(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=[row["id"] for row in tools])
    second, _ = job(client, product)
    with ThreadPoolExecutor(max_workers=2) as pool:
        undoing = pool.submit(transition, client, current, "undo",
                              stepId=current["operations"][0]["id"], reason="Rework")
        assigning = pool.submit(transition, client, second, "assign", supplierId=vendors[1]["id"])
        results = [undoing.result()[0].status_code, assigning.result()[0].status_code]
    assert sorted(results) == [200, 409]
    holder = current if results[0] == 200 else second
    assert all(row["checkout"]["recordId"] == holder["id"] for row in inventory(client)["items"])
    assert record(client, current["id"])["record"]["status"] == (
        "in_progress" if results[0] == 200 else "completed"
    )
    ManufacturingRepository(settings).snapshot()


def test_undo_repairs_pickup_left_behind_by_an_older_undo(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    ids = [row["id"] for row in tools]
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=ids)
    current = apply(client, current, "undo", stepId=current["operations"][0]["id"], reason="Reopen work")
    repo = ManufacturingRepository(settings)
    repo.ref("manufacturingRecords", current["id"]).update({
        "operations": [{**current["operations"][0], "returnedToolIds": ids}],
    })
    for value in tools:
        repo.ref("tools", value["id"]).update({"checkout": None})
    repo.snapshot()
    legacy = record(client, current["id"])["record"]
    repaired = apply(client, legacy, "undo", stepId=legacy["operations"][0]["id"],
                     reason="Reverse pickup missed by an earlier undo")
    assert repaired["operations"][0]["returnedToolIds"] == []
    assert inventory(client)["counts"]["withVendor"] == len(tools)
    assert transition(client, repaired, "complete")[0].status_code == 422
    apply(client, repaired, "complete", collectedToolIds=ids)
    ManufacturingRepository(settings).snapshot()


def test_parallel_jobs_cannot_issue_the_same_physical_tools(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    jobs = [job(client, product)[0] for _ in range(2)]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda row: transition(
            client, row, "assign", supplierId=vendors[0]["id"],
        )[0], jobs))
    assert sorted(response.status_code for response in results) == [200, 409]
    assert next(response for response in results if response.status_code == 409).json()["error"][
        "code"
    ] == "tool_unavailable"
    holder = inventory(client)["items"][0]["checkout"]["recordId"]
    waiting = next(row for row in jobs if row["id"] != holder)
    apply(client, waiting, "cancel", reason="Never started; no tools to collect")
    active = record(client, holder)["record"]
    apply(client, active, "complete", collectedToolIds=[row["id"] for row in tools])
    ManufacturingRepository(settings).snapshot()


def test_tools_and_locations_survive_combined_backup_and_restore(tooling_process):
    client, settings, product, tools, vendors = tooling_process
    current, _ = job(client, product)
    current = apply(client, current, "assign", supplierId=vendors[0]["id"])
    current = apply(client, current, "complete", collectedToolIds=[row["id"] for row in tools])
    current = apply(client, current, "undo", stepId=current["operations"][0]["id"], reason="Rework needed")
    expected = inventory(client)["items"]
    row = backup(client)
    apply(client, current, "complete", collectedToolIds=[row["id"] for row in tools])
    preview = inspect(client, row)
    restore(client, row, preview)
    assert inventory(client)["items"] == expected
    assert record(client, current["id"])["record"] == current
    repo = ManufacturingRepository(settings)
    data, control = repo.snapshot()
    content, manifest = archive(data, source="manual", operation_id=uuid4().hex, actor="local-demo",
                                control=control)
    assert manifest["version"] == 4
    assert read_archive(content)[0] == data
    for mutate in (
        lambda value: value["tools"][tools[0]["id"]].update(checkout=None),
        lambda value: value["manufacturingRecords"][current["id"]]["operations"][0].update(
            returnedToolIds=[tools[0]["id"]],
        ),
    ):
        broken = deepcopy(data)
        mutate(broken)
        with pytest.raises(Problem):
            checked_data(broken)


def test_pre_tool_v3_archives_keep_their_original_manifest_and_restore_empty_inventory(app):
    client, settings = app
    create(client, "products", name="Old product")
    data, control = ManufacturingRepository(settings).snapshot()
    content, _ = archive(data, source="manual", operation_id=uuid4().hex, actor="local-demo", control=control)
    old_data = {key: value for key, value in data.items() if key != "tools"}
    with zipfile.ZipFile(io.BytesIO(content)) as source:
        files = {name: source.read(name) for name in source.namelist() if name != "tools.json"}
    manifest = json.loads(files["manifest.json"])
    manifest["version"] = 3
    manifest["files"].pop("tools.json")
    manifest["counts"].pop("tools")
    manifest["dataHash"] = digest(old_data)
    manifest["checksum"] = digest({key: value for key, value in manifest.items() if key != "checksum"})
    files["manifest.json"] = json.dumps(manifest).encode()
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as output:
        for name, value in files.items():
            output.writestr(name, value)
    recovered, checked_manifest = read_archive(target.getvalue())
    assert recovered == data
    assert checked_manifest == manifest
