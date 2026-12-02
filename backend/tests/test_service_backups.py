import io
import json
import zipfile
from datetime import timedelta
from uuid import uuid4

import pytest

from backend.app.backups import archive, read_archive
from backend.app.domain import today
from backend.app.shared_backups import read_archive as read_shared_archive
from backend.app.storage import digest
from backend.tests.test_firestore import client as client
from backend.tests.test_firestore import headers
from backend.tests.test_firestore import repo as repo
from backend.tests.test_firestore import settings as settings
from backend.tests.test_manufacturing import create
from backend.tests.test_service_files import PDF, upload
from backend.tests.test_service_plans import duplicate_plan_history
from backend.tests.test_service_records import engineer, manual_plan, save, service, stage
from backend.tests.test_shared_backups import backup
from backend.tests.test_shared_backups import shared as shared


def test_service_backup_history_report_ids_and_plan_rebuild(client, repo):
    worker = engineer(client, repo)
    record = service(client, repo, assigned=[worker])
    record = stage(client, repo, record, "in_progress")
    record = stage(client, repo, record, "completed", activities="Restorable service",
                   nextServiceOn=(today() + timedelta(days=30)).isoformat())
    _, path = upload(client, repo, record)
    attachment = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    revisions, control = repo.snapshot()
    content, manifest = archive(revisions, source="manual", operation_id="services-test",
                                actor="local-demo", control=control)
    restored, original = read_archive(content)
    assert original == manifest
    assert manifest["version"] == 5
    assert manifest["counts"]["engineer"] == manifest["counts"]["service_record"] == 1
    assert manifest["counts"]["service_attachment"] == 1
    assert {row["id"]: row for row in restored} == {row["id"]: row for row in revisions}
    assert next(row for row in restored if row["id"] == attachment["id"]) == attachment
    namespace, _ = repo.stage(restored)
    plans = [row.to_dict() for row in namespace.collection("nextServicePlans").stream()]
    assert plans[0]["entityId"] != record["entityId"]
    assert plans[0]["nextServiceOn"] == record["data"]["nextServiceOn"]


def test_restoring_duplicate_plans_consolidates_without_rewriting_history(client, repo):
    account = save(client, repo, "/accounts", {"name": "Duplicate schedule recovery"})
    plan, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-13")
    revisions = duplicate_plan_history(repo, plan)
    content, _ = archive(revisions, source="manual", operation_id="duplicate-plans-fixture",
                         actor="local-demo", control=repo.control)
    recovery = client.app.state.recovery
    preview = recovery.inspect(content, "local-demo")
    assert any("Duplicate scheduled plans" in warning for warning in preview["warnings"])
    recovery.restore(content, "local-demo", preview["token"], "RESTORE", uuid4().hex)
    plans = client.get("/api/next-service").json()["items"]
    assert len(plans) == 1 and plans[0]["entityId"] == plan["entityId"]
    assert client.get("/api/next-service?status=cancelled").json()["total"] == 2
    restored = {raw["id"]: digest(raw) for raw in repo.snapshot()[0]}
    assert all(restored[raw["id"]] == digest(raw) for raw in revisions)
    save(client, repo, "/next-service", {
        "accountId": account["entityId"], "dates": ["2032-12-13"],
    }, expected=409)


def test_combined_restore_keeps_report_bytes_and_fences_pending_uploads(shared):
    client, repo, _ = shared
    worker = engineer(client, repo)
    record = service(client, repo, assigned=[worker])
    record = stage(client, repo, record, "in_progress")
    record = stage(client, repo, record, "completed", activities="Combined recovery visit",
                   nextServiceOn=(today() + timedelta(days=60)).isoformat())
    _, path = upload(client, repo, record)
    attachment = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    saved = backup(client)
    extra = engineer(client, repo, name="After backup")
    current = repo.current(record["entityId"])
    _, pending = upload(client, repo, current, name="pending.pdf")
    recovery = client.app.state.recovery
    content, _ = recovery.get(saved["id"])
    preview = recovery.inspect(content, "local-demo")
    recovery.restore(content, "local-demo", preview["token"], "RESTORE", uuid4().hex)
    assert client.get(f"/api/entities/engineer/{extra['entityId']}").status_code == 404
    plans = client.get("/api/next-service").json()["items"]
    assert plans[0]["nextServiceOn"] == record["data"]["nextServiceOn"]
    download = f"/api/service-records/{record['entityId']}/attachments/{attachment['entityId']}/download"
    assert client.get(download).content == PDF
    assert client.put(pending, content=PDF, headers=headers(repo)).status_code == 409
    assert any(row["source"] == "pre-restore" and row["counts"]["engineer"] == 2 for row in recovery.rows())


def test_combined_backup_restores_inactive_discarded_and_withdrawn_history(shared):
    client, repo, _ = shared
    product = create(client, "products", name="Product retained with service history")
    worker = engineer(client, repo)
    completed = service(client, repo, assigned=[worker])
    completed = stage(client, repo, completed, "in_progress")
    completed = stage(client, repo, completed, "completed", activities="Inspection and lubrication",
                      suggestion="Replace filters at the next visit",
                      nextServiceOn=(today() + timedelta(days=30)).isoformat())
    _, path = upload(client, repo, completed)
    active = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    discarded = service(client, repo, account=repo.current(completed["data"]["accountId"]),
                        assigned=[worker], issueDescription="Duplicate enquiry", customerFeedback="Duplicate")
    _, path = upload(client, repo, discarded)
    withdrawn = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    save(client, repo,
         f"/service-records/{discarded['entityId']}/attachments/{withdrawn['entityId']}/withdraw",
         {"reason": "Superseded report"}, withdrawn)
    save(client, repo, f"/service-records/{discarded['entityId']}/discard",
         {"reason": "Duplicate service"}, repo.current(discarded["entityId"]))
    save(client, repo, f"/engineers/{worker['entityId']}", {**worker["data"], "active": False},
         worker, "PATCH")
    revisions = repo.snapshot()[0]
    saved = backup(client)
    recovery = client.app.state.recovery
    content, _ = recovery.get(saved["id"])
    restored, manifest = read_shared_archive(content)
    expected = {row["id"]: row for row in revisions}
    assert {row["id"]: row for row in restored["sales"]} == expected
    assert manifest["counts"]["engineer"] == 1
    assert manifest["counts"]["service_record"] == manifest["counts"]["service_attachment"] == 2
    assert restored["manufacturing"]["products"][product["id"]]["name"] == product["name"]
    with zipfile.ZipFile(io.BytesIO(content)) as outer:
        with zipfile.ZipFile(io.BytesIO(outer.read("salestrackr.zip"))) as inner:
            assert {"engineers.json", "service-records.json", "service-attachments.json"} <= set(
                inner.namelist(),
            )
            assert all(name.endswith(".json") for name in inner.namelist())
    engineer(client, repo, name="Created after the backup")
    preview = recovery.inspect(content, "local-demo")
    recovery.restore(content, "local-demo", preview["token"], "RESTORE", uuid4().hex)
    assert {row["id"]: row for row in repo.snapshot()[0]} == expected
    assert not repo.current(worker["entityId"])["data"]["active"]
    assert repo.current(discarded["entityId"])["data"]["discarded"]
    plans = client.get("/api/next-service").json()["items"]
    assert plans[0]["nextServiceOn"] == completed["data"]["nextServiceOn"]
    assert client.get(f"/api/manufacturing/products/{product['id']}").status_code == 200
    for attachment in (active, withdrawn):
        path = (f"/api/service-records/{attachment['data']['serviceRecordId']}"
                f"/attachments/{attachment['entityId']}/download")
        assert client.get(path).content == PDF


def test_service_index_gate_rejects_missing_or_building_indexes():
    from scripts.service_indexes import missing_indexes, required_indexes
    required = required_indexes()
    existing = [{**row, "state": "READY"} for row in required]
    assert not missing_indexes(existing)
    existing[0]["state"] = "CREATING"
    assert missing_indexes(existing) == [required[0]]


def test_version_two_archive_keeps_original_counts_and_checksums(client, repo):
    content, manifest = archive([], source="manual", operation_id="version-two-fixture",
                                actor="local-demo", control=repo.control)
    service_files = {
        "engineers.json", "service-records.json", "service-attachments.json", "service-plans.json",
    }
    manifest["version"] = 2
    manifest["counts"] = {key: value for key, value in manifest["counts"].items()
                          if key not in ("engineer", "service_record", "service_attachment", "service_plan")}
    manifest["files"] = {key: value for key, value in manifest["files"].items() if key not in service_files}
    manifest["checksum"] = digest({key: value for key, value in manifest.items() if key != "checksum"})
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(content)) as source, zipfile.ZipFile(output, "w") as target:
        for name in source.namelist():
            if name in service_files:
                continue
            target.writestr(name, json.dumps(manifest) if name == "manifest.json" else source.read(name))
    revisions, original = read_archive(output.getvalue())
    assert revisions == [] and original == manifest
    record = service(client, repo, assigned=[engineer(client, repo)])
    _, path = upload(client, repo, record)
    attachment = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    current = {row["id"]: row for row in repo.snapshot()[0]}
    recovery = client.app.state.recovery
    preview = recovery.inspect(output.getvalue(), "local-demo")
    recovery.restore(output.getvalue(), "local-demo", preview["token"], "RESTORE", uuid4().hex)
    assert repo.snapshot()[0] == []
    safety = next(row for row in recovery.rows() if row["source"] == "pre-restore")
    preserved = read_archive(recovery.get(safety["id"])[0])[0]
    assert {row["id"]: row for row in preserved} == current
    assert attachment["id"] in {row["id"] for row in preserved}


def test_sales_cleanup_keeps_service_history_shared_payloads_and_reports(client, repo):
    from backend.tests.test_firestore import cleanup_body, cleanup_record
    worker = engineer(client, repo)
    record = service(client, repo, assigned=[worker])
    _, path = upload(client, repo, record)
    attachment = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    sale = cleanup_record(repo, record["data"]["accountId"])
    repo.stage(repo.snapshot()[0])
    response = client.post("/api/settings/record-cleanup", json=cleanup_body(sale), headers=headers(repo))
    assert response.status_code == 200, response.text
    assert repo.current(record["entityId"])["data"]["engineerIds"] == [worker["entityId"]]
    assert repo.current(attachment["entityId"])["data"]["fileId"] == attachment["data"]["fileId"]
    assert client.get(
        f"/api/service-records/{record['entityId']}/attachments/{attachment['entityId']}/download",
    ).content == PDF


def test_manual_plans_roundtrip_combined_restore_and_fence_old_forms(shared):
    client, repo, _ = shared
    account = save(client, repo, "/accounts", {"name": "Manual recovery customer"})
    initial, _ = manual_plan(client, repo, account["entityId"], suggestion="Check bearings")
    plan, stale_body = manual_plan(
        client, repo, account["entityId"], current=initial, nextServiceOn="2034-02-28",
    )
    extra_plan, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2034-03-01")
    completed_plan, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2034-03-02")
    save(client, repo, f"/next-service/{completed_plan['entityId']}/status",
         {"status": "completed"}, completed_plan)
    cancelled_account = save(client, repo, "/accounts", {"name": "Cancelled manual recovery"})
    cancelled, _ = manual_plan(client, repo, cancelled_account["entityId"])
    save(client, repo, f"/next-service/{cancelled['entityId']}/status",
         {"status": "cancelled", "reason": "Not needed"}, cancelled)
    expected = {row["id"]: row for row in repo.snapshot()[0]}
    old_headers = headers(repo)
    saved = backup(client)
    recovery = client.app.state.recovery
    content, _ = recovery.get(saved["id"])
    parsed, manifest = read_shared_archive(content)
    assert manifest["counts"]["service_plan"] == 4
    assert {row["id"]: row for row in parsed["sales"]} == expected
    manual_plan(client, repo, account["entityId"], nextServiceOn="2035-01-01")
    preview = recovery.inspect(content, "local-demo")
    recovery.restore(content, "local-demo", preview["token"], "RESTORE", uuid4().hex)
    assert {row["id"]: row for row in repo.snapshot()[0]} == expected
    rows = client.get("/api/next-service").json()["items"]
    assert [row["entityId"] for row in rows] == [plan["entityId"], extra_plan["entityId"]]
    assert rows[0]["nextServiceOn"] == "2034-02-28"
    assert client.get("/api/next-service?status=completed").json()["items"][0]["entityId"] == completed_plan[
        "entityId"
    ]
    assert initial["id"] in expected
    assert client.patch(f"/api/next-service/{plan['entityId']}", json={
        **stale_body, "writeId": uuid4().hex, "baseRevision": plan["id"],
    }, headers=old_headers).status_code == 409


@pytest.mark.parametrize("version", [3, 4])
def test_older_service_archives_remain_readable_and_restorable(client, repo, version):
    visit = service(client, repo, assigned=[engineer(client, repo)])
    visit = stage(client, repo, visit, "in_progress")
    stage(client, repo, visit, "completed", activities="Older completed visit", nextServiceOn="2034-04-04")
    revisions, control = repo.snapshot()
    revisions = [raw for raw in revisions if raw["entityType"] != "service_plan"]
    expected_date = "2034-04-04"
    if version == 4:
        from backend.app.service_records import manual_plan_id

        old_manual, _ = manual_plan(client, repo, visit["data"]["accountId"], nextServiceOn="2034-05-05")
        old_manual = {
            **old_manual, "entityId": manual_plan_id(visit["data"]["accountId"], None),
            "action": "set_manual_plan",
            "data": {key: value for key, value in old_manual["data"].items() if key != "completedOn"},
        }
        revisions.append(old_manual)
        expected_date = "2034-05-05"
    content, manifest = archive(revisions, source="manual", operation_id="older-service-fixture",
                                actor="local-demo", control=control)
    manifest["version"] = version
    if version == 3:
        manifest["counts"].pop("service_plan")
        manifest["files"].pop("service-plans.json")
    manifest["checksum"] = digest({key: value for key, value in manifest.items() if key != "checksum"})
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(content)) as source, zipfile.ZipFile(output, "w") as target:
        for name in source.namelist():
            if version == 4 or name != "service-plans.json":
                target.writestr(name, json.dumps(manifest) if name == "manifest.json" else source.read(name))
    old_content = output.getvalue()
    restored, original = read_archive(old_content)
    assert original == manifest and {row["id"]: row for row in restored} == {
        row["id"]: row for row in revisions
    }
    manual, _ = manual_plan(client, repo, visit["data"]["accountId"])
    recovery = client.app.state.recovery
    preview = recovery.inspect(old_content, "local-demo")
    recovery.restore(old_content, "local-demo", preview["token"], "RESTORE", uuid4().hex)
    plans = client.get("/api/next-service").json()["items"]
    assert len(plans) == 1 and plans[0]["nextServiceOn"] == expected_date
    after = {raw["id"]: raw for raw in repo.snapshot()[0]}
    assert all(after[raw["id"]] == raw for raw in revisions)
    assert client.get(f"/api/entities/service_plan/{manual['entityId']}").status_code == 404
    safety = next(row for row in recovery.rows() if row["source"] == "pre-restore")
    assert manual["id"] in {row["id"] for row in read_archive(recovery.get(safety["id"])[0])[0]}
