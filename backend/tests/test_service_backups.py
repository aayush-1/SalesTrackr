import io
import json
import zipfile
from datetime import timedelta
from uuid import uuid4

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
from backend.tests.test_service_records import engineer, save, service, stage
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
    assert manifest["version"] == 3
    assert manifest["counts"]["engineer"] == manifest["counts"]["service_record"] == 1
    assert manifest["counts"]["service_attachment"] == 1
    assert {row["id"]: row for row in restored} == {row["id"]: row for row in revisions}
    assert next(row for row in restored if row["id"] == attachment["id"]) == attachment
    namespace, _ = repo.stage(restored)
    plans = [row.to_dict() for row in namespace.collection("nextServicePlans").stream()]
    assert plans[0]["entityId"] == record["entityId"]
    assert plans[0]["nextServiceOn"] == record["data"]["nextServiceOn"]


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
    assert client.get("/api/next-service").json()["items"][0]["entityId"] == record["entityId"]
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
    assert client.get("/api/next-service").json()["items"][0]["entityId"] == completed["entityId"]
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
    service_files = {"engineers.json", "service-records.json", "service-attachments.json"}
    manifest["version"] = 2
    manifest["counts"] = {key: value for key, value in manifest["counts"].items()
                          if key not in ("engineer", "service_record", "service_attachment")}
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
