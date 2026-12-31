import hashlib
import io
import zipfile
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from backend.app.domain import Problem
from backend.app.service_files import FOLDER, MAX_UPLOAD, DriveServiceStore, ServiceFiles, validate_file
from backend.tests.test_firestore import client as client
from backend.tests.test_firestore import headers
from backend.tests.test_firestore import repo as repo
from backend.tests.test_firestore import settings as settings
from backend.tests.test_service_records import save, service

PDF = b"%PDF-1.4\n% local synthetic service report\n%%EOF\n"


def upload(client, repo, record, content=PDF, name="report.pdf"):
    from uuid import uuid4

    body = {"writeId": uuid4().hex, "entityId": record["entityId"], "baseRevision": record["id"],
            "data": {"name": name, "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}}
    response = client.post(f"/api/service-records/{record['entityId']}/uploads",
                           json=body, headers=headers(repo))
    assert response.status_code == 200, response.text
    value = response.json()
    path = f"/api/service-records/{record['entityId']}/uploads/{value['operation']['id']}/content"
    return value, path


def test_visit_editor_can_download_but_not_add_or_withdraw_reports(client, repo):
    record = service(client, repo)
    _, path = upload(client, repo, record)
    attachment = client.put(path, content=PDF, headers=headers(repo)).json()["revision"]
    assert client.put("/api/settings/access", headers=headers(repo), json={
        "roles": [{"id": "visits", "name": "Visits", "permissions": ["service.update"]}],
        "users": [{"email": "field@gmail.com", "roles": ["visits"]}],
    }).is_success
    client.cookies.set("trackr-demo-None", "field@gmail.com")
    base = f"/api/service-records/{record['entityId']}"
    report = f"{base}/attachments/{attachment['entityId']}"
    assert client.get(report + "/download").content == PDF
    assert client.post(base + "/uploads", headers=headers(repo), json={}).status_code == 403
    assert client.put(path, content=PDF, headers=headers(repo)).status_code == 403
    assert client.post(report + "/withdraw", headers=headers(repo), json={}).status_code == 403
    customer = client.get(base + "/detail").json()["related"]["account"]
    assert set(customer["data"]) == {"name", "machines"}
    assert client.get(f"/api/entities/account/{customer['entityId']}").status_code == 403


def test_retry_withdraw_download_and_missing_local_report(client, repo, settings):
    record = service(client, repo)
    prepared, path = upload(client, repo, record)
    assert prepared["saved"]["revision"]["data"]["fileRoutingLocked"]
    response = client.put(path, content=PDF, headers=headers(repo))
    assert response.status_code == 200, response.text
    attachment = response.json()["revision"]
    assert client.put(path, content=PDF, headers=headers(repo)).json()["revision"] == attachment
    assert client.get(f"/api/service-records/{record['entityId']}/attachments").json()["total"] == 1
    download = f"/api/service-records/{record['entityId']}/attachments/{attachment['entityId']}/download"
    assert client.get(download).content == PDF
    save(client, repo, f"/service-records/{record['entityId']}/attachments/{attachment['entityId']}/withdraw",
         {"reason": "Wrong scan"}, attachment)
    assert client.get(f"/api/service-records/{record['entityId']}/attachments").json()["total"] == 0
    assert client.get(f"/api/service-records/{record['entityId']}/attachments?includeWithdrawn=true").json()[
        "total"
    ] == 1
    assert client.get(download).content == PDF
    (settings.data_dir / "service-files" / f"{attachment['data']['fileId']}.json").unlink()
    assert client.get(download).status_code == 409


def test_upload_guards_changed_bytes_and_generation(client, repo):
    record = service(client, repo)
    _, path = upload(client, repo, record)
    assert client.put(path, content=PDF).status_code == 403
    assert client.put(path, content=b"<html>not a report", headers=headers(repo)).status_code == 422
    assert client.put(path, content=b"x" * (MAX_UPLOAD + 1), headers=headers(repo)).status_code == 413
    repo.workspace.update({"generation": "different-generation"})
    assert client.put(path, content=PDF, headers=headers(repo)).status_code == 409


def test_file_success_database_failure_reuses_one_file(client, repo, settings):
    record = service(client, repo)
    prepared, path = upload(client, repo, record)
    commit = repo.commit

    def fail_attachment(revision, **kwargs):
        if revision["entityType"] == "service_attachment":
            raise Problem("Temporary database failure", 503, "unavailable")
        return commit(revision, **kwargs)

    with patch.object(repo, "commit", side_effect=fail_attachment):
        assert client.put(path, content=PDF, headers=headers(repo)).status_code == 503
    files = ServiceFiles(repo, settings)
    assert files.store.metadata(prepared["operation"]["fileId"])
    assert client.put(path, content=PDF, headers=headers(repo)).status_code == 200
    assert len(list((settings.data_dir / "service-files").glob("*.bin"))) == 1


@pytest.mark.parametrize("name,data", [("bad.pdf", b"<html>"), ("bad.exe", b"MZ"),
                                      ("..\\report.pdf", PDF), ("bad.png", PDF), ("bad.docx", b"PK")])
def test_unsupported_content(name, data):
    with pytest.raises(Problem):
        validate_file(name, len(data), hashlib.sha256(data).hexdigest(), data)


def test_folder_mapping_recovery_and_moved_folder_detection(client, repo, settings):
    record = service(client, repo)
    _, path = upload(client, repo, record)
    result = client.put(path, content=PDF, headers=headers(repo))
    assert result.status_code == 200, result.text
    attachment = result.json()["revision"]
    files = ServiceFiles(repo, settings)
    for row in repo.workspace.collection("serviceFolders").stream():
        row.reference.delete()
    destination = files.destination(repo.current(record["entityId"])["data"], repo.generation)
    assert destination[2] == attachment["data"]["folderId"]
    import json
    folder = settings.data_dir / "service-files" / f"{destination[2]}.json"
    metadata = json.loads(folder.read_text())
    folder.write_text(json.dumps({**metadata, "parents": ["moved-away"]}))
    with pytest.raises(Problem, match="moved"):
        files.destination(repo.current(record["entityId"])["data"], repo.generation)
    assert len(list((settings.data_dir / "service-files").glob("*.json"))) == 4


@pytest.mark.parametrize("suffix,entry", [(".docx", "word/document.xml"), (".xlsx", "xl/workbook.xml")])
def test_office_containers_are_bounded_and_macros_rejected(suffix, entry):
    def document(macro=False):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("[Content_Types].xml", "<Types/>")
            archive.writestr(entry, "<document/>")
            if macro:
                archive.writestr("word/vbaProject.bin", b"macro")
        return output.getvalue()
    for macro in (False, True):
        data = document(macro)
        if macro:
            with pytest.raises(Problem):
                validate_file("report" + suffix, len(data), hashlib.sha256(data).hexdigest(), data)
        else:
            assert validate_file("report" + suffix, len(data), hashlib.sha256(data).hexdigest(), data)


def test_drive_reserved_ids_private_folders_and_lost_response(client, repo, settings):
    record = service(client, repo)
    backend = Mock()
    backend._execute.side_effect = lambda request: request.execute()
    backend.allocate.side_effect = lambda: "file-" + uuid4().hex
    backend._list.return_value = []
    backend._api.return_value.permissions.return_value.list.return_value.execute.return_value = {
        "permissions": [{"type": "user"}],
    }
    rows = {"private-service-root": {"id": "private-service-root", "mimeType": FOLDER, "trashed": False}}

    def get(fileId, **kwargs):
        def execute():
            if fileId not in rows:
                raise Problem("Missing", 503, "drive_missing")
            return rows[fileId].copy()
        return Mock(execute=execute)

    def create(body, media_body=None, **kwargs):
        def execute():
            data = media_body.getbytes(0, media_body.size()) if media_body else b""
            rows.setdefault(body["id"], {**body, "trashed": False, "size": len(data),
                                        "md5Checksum": hashlib.md5(data).hexdigest()})
            raise Problem("Response lost after successful creation", 503, "drive_network")
        return Mock(execute=execute)

    backend._api.return_value.files.return_value.get.side_effect = get
    backend._api.return_value.files.return_value.create.side_effect = create
    with patch("backend.app.service_files.DriveBackend", return_value=backend):
        store = DriveServiceStore(settings)
    store.root = "private-service-root"
    files = ServiceFiles(repo, settings, store=store)
    first = files.destination(record["data"], repo.generation)
    assert files.destination(record["data"], repo.generation) == first
    assert len(rows) == 4
    file_id = store.allocate()
    metadata = store.write(file_id, "report.pdf", first[2], files.properties(record["entityId"], uuid4().hex),
                           "application/pdf", PDF)
    assert metadata["id"] == file_id and metadata["size"] == len(PDF)
    backend._api.return_value.permissions.return_value.list.return_value.execute.return_value = {
        "permissions": [{"type": "anyone"}],
    }
    with pytest.raises(Problem, match="private"):
        files.destination(record["data"], repo.generation)
