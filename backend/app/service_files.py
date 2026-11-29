"""Private service reports with reserved file IDs and retryable, generation-fenced uploads."""

import hashlib
import io
import json
import re
import time
import zipfile
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from google.cloud import firestore
from google.cloud.firestore_v1.base_query import FieldFilter
from googleapiclient.http import MediaIoBaseDownload, MediaIoBaseUpload

from .domain import (
    DiscardChange,
    Identifier,
    Model,
    Name,
    Problem,
    ServiceAttachmentData,
    ServiceData,
    Write,
    now,
    today,
)
from .manufacturing_drive import require_private
from .service_records import check_id, projected_page, require_services
from .storage import DriveBackend, digest

MAX_UPLOAD = 20 * 1024 * 1024
APP = "salestrackr-service-files"
FOLDER = "application/vnd.google-apps.folder"
CONTENT_PATH = re.compile(r"^/api/service-records/[a-zA-Z0-9_-]+/uploads/[a-zA-Z0-9_-]+/content$")
FORMATS = {
    ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}


class UploadFields(Model):
    name: Name
    size: int
    sha256: str


def validate_file(name, size, checksum, content=None):
    suffix = Path(name).suffix.lower()
    if (suffix not in FORMATS or any(char in name for char in '\\/:<>|"')
            or any(ord(char) < 32 for char in name) or not 0 < size <= MAX_UPLOAD
            or not re.fullmatch(r"[a-f0-9]{64}", checksum)):
        raise Problem("Use PDF, JPG, PNG, DOCX or XLSX files up to 20 MiB with a plain filename.")
    if content is not None:
        if len(content) != size or hashlib.sha256(content).hexdigest() != checksum:
            raise Problem("The file differs from the prepared upload. Select the original file.")
        valid = {
            ".pdf": content.startswith(b"%PDF-"),
            ".jpg": content.startswith(b"\xff\xd8\xff"),
            ".jpeg": content.startswith(b"\xff\xd8\xff"),
            ".png": content.startswith(b"\x89PNG\r\n\x1a\n"),
        }.get(suffix, False)
        if suffix in (".docx", ".xlsx"):
            try:
                with zipfile.ZipFile(io.BytesIO(content)) as source:
                    entries = source.infolist()
                    required = "word/document.xml" if suffix == ".docx" else "xl/workbook.xml"
                    valid = (
                        required in source.namelist() and "[Content_Types].xml" in source.namelist()
                        and len(entries) <= 10000
                        and sum(row.file_size for row in entries) <= 100 * 1024 * 1024
                        and not any("vbaproject" in row.filename.lower() or row.flag_bits & 1
                                    for row in entries)
                    )
            except zipfile.BadZipFile:
                valid = False
        if not valid:
            raise Problem("The file contents do not match a supported, non-macro report format.",
                          code="file_format")
    return FORMATS[suffix]


class LocalServiceStore:
    def __init__(self, settings):
        self.directory = settings.data_dir / "service-files"
        self.directory.mkdir(parents=True, exist_ok=True)
        self.root = "local-service-root"

    def allocate(self):
        return uuid4().hex

    def metadata(self, file_id):
        path = self.directory / f"{file_id}.json"
        return json.loads(path.read_text()) if path.exists() else None

    def write(self, file_id, name, parent, properties, mime, content=None):
        if not self.metadata(file_id):
            if content is not None:
                temporary = self.directory / f"{file_id}-{uuid4().hex}.tmp"
                temporary.write_bytes(content)
                temporary.replace(self.directory / f"{file_id}.bin")
            value = {
                "id": file_id, "name": name, "parents": [parent], "appProperties": properties,
                "mimeType": mime, "trashed": False, "size": len(content) if content else 0,
                "md5Checksum": hashlib.md5(content).hexdigest() if content else "",
            }
            temporary = self.directory / f"{file_id}-{uuid4().hex}.tmp"
            temporary.write_text(json.dumps(value))
            temporary.replace(self.directory / f"{file_id}.json")
        return self.metadata(file_id)

    def find(self, properties):
        rows = [json.loads(path.read_text()) for path in self.directory.glob("*.json")]
        return [row for row in rows if all(row["appProperties"].get(k) == v for k, v in properties.items())]

    def content(self, file_id):
        try:
            with (self.directory / f"{file_id}.bin").open("rb") as source:
                return source.read(MAX_UPLOAD + 1)
        except FileNotFoundError:
            raise Problem("The saved report file is missing.", 409, "file_missing") from None


class DriveServiceStore:
    def __init__(self, settings):
        self.backend = DriveBackend(settings.token_json, settings.root_id)
        self.root = settings.root_id

    def allocate(self):
        return self.backend.allocate()

    def metadata(self, file_id):
        try:
            return self.backend._execute(self.backend._api().files().get(
                fileId=file_id, fields="id,name,parents,appProperties,mimeType,trashed,size,md5Checksum",
            ))
        except Problem as error:
            if error.code != "drive_missing":
                raise
            return None

    def write(self, file_id, name, parent, properties, mime, content=None):
        if not self.metadata(file_id):
            body = {"id": file_id, "name": name, "parents": [parent],
                    "appProperties": properties, "mimeType": mime}
            arguments = {"body": body, "fields": "id"}
            if content is not None:
                arguments["media_body"] = MediaIoBaseUpload(io.BytesIO(content), mimetype=mime)
            try:
                self.backend._execute(self.backend._api().files().create(**arguments))
            except Problem:
                if not self.metadata(file_id):
                    raise
        return self.metadata(file_id)

    def find(self, properties):
        query = " and ".join(f"appProperties has {{ key='{key}' and value='{value}' }}"
                             for key, value in properties.items())
        return list(self.backend._list(query))

    def content(self, file_id):
        output = io.BytesIO()
        download = MediaIoBaseDownload(output, self.backend._api().files().get_media(fileId=file_id))
        done = False
        while not done:
            _, done = download.next_chunk()
            if output.tell() > MAX_UPLOAD:
                raise Problem("The Drive file exceeds its saved size.", 409, "file_changed")
        return output.getvalue()

class ServiceFiles:
    def __init__(self, repo, settings, store=None):
        self.repo, self.settings = repo, settings
        self.store = store or (LocalServiceStore(settings) if settings.mode == "demo" else DriveServiceStore(
            settings,
        ))
        self.identity = digest([settings.firestore_project, settings.firestore_database,
                                settings.firestore_workspace, self.store.root])

    def guard(self, generation, control=None):
        guard_upload(self.repo, generation, control)

    def folder(self, service, generation, parent, role):
        properties = {"app": APP, "workspace": self.identity, "role": role}
        if role != "reports":
            properties["account"] = service["accountId"]
        if role == "machine":
            properties["machine"] = service.get("machineId") or "common"
        ref = self.repo.workspace.collection("serviceFolders").document(digest(properties))
        existing = ref.get().to_dict()
        candidate = (existing or {}).get("id")
        recovered = False
        if not candidate:
            # Restored snapshots can reconnect mappings, but never recreate a missing saved folder.
            for row in self.repo.list("service_attachment"):
                data = row["data"]
                if (data["storageIdentity"] == self.identity
                        and (role == "reports" or data["accountId"] == service["accountId"])
                        and (role != "machine" or data.get("machineId") == service.get("machineId"))):
                    key = {"reports": "reportsFolderId", "account": "accountFolderId",
                           "machine": "folderId"}[role]
                    candidate, recovered = data[key], True
                    break
        if not candidate:
            matches = self.store.find(properties)
            if len(matches) > 1:
                raise Problem("More than one managed service folder exists.", 409, "folder_changed")
            candidate = matches[0]["id"] if matches else self.store.allocate()
            recovered = bool(matches)
        found = bool(recovered or self.store.metadata(candidate))

        @firestore.transactional
        def claim(transaction):
            self.guard(generation, self.repo.workspace.get(transaction=transaction).to_dict())
            mapping = ref.get(transaction=transaction).to_dict()
            if mapping and mapping["parent"] != parent:
                raise Problem("The service folder root changed.", 409, "folder_changed")
            value = mapping or {"id": candidate, "parent": parent, "created": found}
            transaction.set(ref, value)
            return value

        mapping = claim(self.repo.client.transaction())
        metadata = self.store.metadata(mapping["id"])
        if mapping["created"] and not metadata:
            raise Problem("The saved service folder is missing. Restore it in Drive.", 409, "folder_missing")
        account = self.repo.current(service["accountId"], "account")["data"]
        name = ("Service Reports" if role == "reports" else
                f"{account['name']} [{service['accountId'][:8]}]" if role == "account"
                else f"{service['machineName']} [{service['machineId'][:8]}]"
                if service.get("machineId") else "Common")
        if not metadata:
            self.guard(generation)
            metadata = self.store.write(mapping["id"], name, parent, properties, FOLDER)
        self.check(metadata, parent, properties, FOLDER)
        if isinstance(self.store, DriveServiceStore):
            require_private(self.store.backend, mapping["id"])
        ref.set({**mapping, "created": True})
        return mapping["id"], metadata["name"]

    @staticmethod
    def check(metadata, parent, properties, mime):
        if (not metadata or metadata.get("trashed") or metadata.get("parents") != [parent]
                or metadata.get("mimeType") != mime or metadata.get("appProperties") != properties):
            raise Problem("The managed Drive item was moved or replaced.", 409, "file_changed")

    def destination(self, service, generation):
        self.guard(generation)
        if isinstance(self.store, DriveServiceStore):
            root = self.store.metadata(self.store.root)
            if not root or root.get("trashed") or root["mimeType"] != FOLDER:
                raise Problem("The configured Drive root is unavailable.", 503, "folder_missing")
            require_private(self.store.backend, self.store.root)
        reports, _ = self.folder(service, generation, self.store.root, "reports")
        account, account_name = self.folder(service, generation, reports, "account")
        leaf, machine_name = self.folder(service, generation, account, "machine")
        return reports, account, leaf, f"SalesTrackr / Service Reports / {account_name} / {machine_name}"

    def properties(self, service_id, operation_id):
        return {"app": APP, "workspace": self.identity, "service": service_id, "upload": operation_id}


def guard_upload(repo, generation, control=None):
    control = control or repo.workspace.get().to_dict()
    repo.check_generation(generation, control)
    if (control.get("pendingRecordCleanup")
            or (control.get("backupLease") or {}).get("expires", 0) > time.time()):
        raise Problem("Backup or cleanup is in progress. Retry this upload shortly.", 503, "files_busy")

def service_files_router(repo, settings, mutate):
    router = APIRouter(prefix="/api/service-records")

    def ready():
        require_services(repo, settings)
        return ServiceFiles(repo, settings)

    def operation(service_id, operation_id, actor):
        value = repo.workspace.collection("serviceUploads").document(operation_id).get().to_dict()
        if not value or value["serviceRecordId"] != service_id or value["actor"] != actor:
            raise Problem("Upload operation not found.", 404, "not_found")
        return value

    @router.get("/{service_id}/uploads")
    def pending(service_id: Identifier, request: Request):
        ready()
        repo.current(service_id, "service_record")
        values = [item.to_dict() for item in repo.workspace.collection("serviceUploads")
                  .where(filter=FieldFilter("serviceRecordId", "==", service_id)).stream()]
        return {"items": [value for value in values if value["actor"] == request.state.actor
                          and value["generation"] == repo.generation
                          and not value["completed"] and not value.get("rejected")]}

    @router.post("/{service_id}/uploads")
    def prepare(service_id: Identifier, body: Write[UploadFields], request: Request):
        files = ready()
        check_id(service_id, body)
        generation = request.headers.get("x-salestrackr-generation")
        files.guard(generation)
        mime = validate_file(body.data.name, body.data.size, body.data.sha256)
        result = mutate("service_record", body, "prepare_service_upload", request,
                        lambda old: ServiceData.model_validate({**old, "fileRoutingLocked": True}))
        row = result["revision"]["data"]
        ref = repo.workspace.collection("serviceUploads").document(body.writeId)
        value = {
            "id": body.writeId, "serviceRecordId": service_id, "actor": request.state.actor,
            "generation": generation, "fileId": files.store.allocate(), "createdAt": now(),
            "accountId": row["accountId"], "machineId": row.get("machineId"),
            "name": body.data.name, "size": body.data.size, "sha256": body.data.sha256, "mimeType": mime,
            "storedName": f"{row['finishedOn'] or row['startOn'] or today()} - SR-{service_id[:12]}"
                          f" - {Path(body.data.name).stem} - {body.writeId[:8]}"
                          f"{Path(body.data.name).suffix.lower()}",
            "completed": False,
        }
        @firestore.transactional
        def reserve(transaction):
            files.guard(generation, repo.workspace.get(transaction=transaction).to_dict())
            previous = ref.get(transaction=transaction).to_dict()
            if previous:
                return previous
            transaction.create(ref, value)
            return value

        value = reserve(repo.client.transaction())
        return {"operation": value, "saved": result}

    @router.put("/{service_id}/uploads/{operation_id}/content")
    async def content(service_id: Identifier, operation_id: Identifier, request: Request):
        from starlette.concurrency import run_in_threadpool

        data = await request.body()

        def upload():
            with repo.lock:
                files = ready()
                value = operation(service_id, operation_id, request.state.actor)
                files.guard(value["generation"])
                files.guard(request.headers.get("x-salestrackr-generation"))
                try:
                    validate_file(value["name"], value["size"], value["sha256"], data)
                except Problem as error:
                    if error.code == "file_format":
                        repo.workspace.collection("serviceUploads").document(operation_id).update({
                            "rejected": True,
                        })
                    raise
                service = repo.current(service_id, "service_record")["data"]
                if service["discarded"] or (
                    service["accountId"], service.get("machineId")
                ) != (value["accountId"], value["machineId"]):
                    raise Problem("The service file destination changed.", 409, "reference_changed")
                reports, account, folder, path = files.destination(service, value["generation"])
                properties = files.properties(service_id, operation_id)
                metadata = files.store.write(
                    value["fileId"], value["storedName"], folder, properties, value["mimeType"], data,
                )
                files.check(metadata, folder, properties, value["mimeType"])
                if isinstance(files.store, DriveServiceStore):
                    require_private(files.store.backend, value["fileId"])
                uploaded_hash = hashlib.sha256(files.store.content(value["fileId"])).hexdigest()
                if (int(metadata.get("size", -1)) != len(data)
                        or metadata.get("md5Checksum") != hashlib.md5(data).hexdigest()
                        or uploaded_hash != value["sha256"]):
                    raise Problem("The Drive file differs from the prepared report.", 409, "file_changed")
                files.guard(value["generation"])
                local = settings.mode == "demo"
                attachment = ServiceAttachmentData(
                    serviceRecordId=service_id, accountId=value["accountId"], machineId=value["machineId"],
                    storage="local" if local else "drive", storageIdentity=files.identity,
                    rootId=files.store.root, reportsFolderId=reports, accountFolderId=account,
                    folderId=folder, fileId=value["fileId"], originalName=value["name"],
                    storedName=value["storedName"], mimeType=value["mimeType"], sizeBytes=len(data),
                    sha256=value["sha256"], pathAtUpload=f"{path} / {value['storedName']}",
                    driveUrl="" if local else f"https://drive.google.com/file/d/{value['fileId']}/view",
                    folderUrl="" if local else f"https://drive.google.com/drive/folders/{folder}",
                    uploadedAt=value["createdAt"], uploadedBy=value["actor"],
                )
                receipt = repo.workspace.collection("serviceUploads").document(operation_id)

                @firestore.transactional
                def preserve_receipt(transaction):
                    files.guard(value["generation"], repo.workspace.get(transaction=transaction).to_dict())
                    operation = receipt.get(transaction=transaction).to_dict()
                    snapshot = operation.get("attachmentData")
                    if snapshot is None:
                        snapshot = attachment.model_dump(mode="json")
                        transaction.update(receipt, {"attachmentData": snapshot})
                    return snapshot

                attachment = ServiceAttachmentData.model_validate(preserve_receipt(repo.client.transaction()))
                ticket = Write[ServiceAttachmentData](
                    writeId=digest(["service_attachment_revision", operation_id]),
                    entityId=digest(["service_attachment", operation_id]), baseRevision=None, data=attachment,
                )
                result = mutate("service_attachment", ticket, "attach_service_report", request,
                                lambda _: attachment, create=True)
                repo.workspace.collection("serviceUploads").document(operation_id).update({"completed": True})
                return result

        return await run_in_threadpool(upload)

    @router.get("/{service_id}/attachments")
    def listing(service_id: Identifier, includeWithdrawn: bool = False,
                offset: int = 0, limit: int = 25):
        ready()
        repo.current(service_id, "service_record")
        rows, total = projected_page(
            repo, "service_attachment", "uploadedAt", lambda row: includeWithdrawn or row["active"],
            max(0, offset), min(200, max(1, limit)), ("serviceRecordId", "==", service_id),
        )
        return {"items": [repo._revision(row["heads"][0]) for row in rows],
                "total": total, **repo.metadata()}

    @router.post("/{service_id}/attachments/{attachment_id}/withdraw")
    def withdraw(service_id: Identifier, attachment_id: Identifier,
                 body: Write[DiscardChange], request: Request):
        ready()
        check_id(attachment_id, body)
        row = repo.current(attachment_id, "service_attachment")
        if row["data"]["serviceRecordId"] != service_id:
            raise Problem("Attachment not found.", 404, "not_found")
        return mutate("service_attachment", body, "withdraw_service_report", request,
                      lambda old: ServiceAttachmentData.model_validate({
                          **old, "active": False, "withdrawalReason": body.data.reason,
                      }))

    @router.get("/{service_id}/attachments/{attachment_id}/download")
    def download(service_id: Identifier, attachment_id: Identifier):
        from urllib.parse import quote

        files = ready()
        repo.current(service_id, "service_record")
        row = repo.current(attachment_id, "service_attachment")["data"]
        if (row["serviceRecordId"] != service_id or row["storageIdentity"] != files.identity
                or row["rootId"] != files.store.root):
            raise Problem("This report is unavailable in the current file storage.", 409, "file_unavailable")
        for file_id, parent, role in (
            (row["reportsFolderId"], row["rootId"], "reports"),
            (row["accountFolderId"], row["reportsFolderId"], "account"),
            (row["folderId"], row["accountFolderId"], "machine"),
        ):
            properties = {"app": APP, "workspace": files.identity, "role": role}
            if role != "reports":
                properties["account"] = row["accountId"]
            if role == "machine":
                properties["machine"] = row["machineId"] or "common"
            files.check(files.store.metadata(file_id), parent, properties, FOLDER)
        metadata = files.store.metadata(row["fileId"])
        if (not metadata or metadata.get("trashed") or metadata.get("parents") != [row["folderId"]]
                or metadata.get("appProperties", {}).get("service") != service_id
                or metadata.get("appProperties", {}).get("workspace") != files.identity
                or metadata.get("appProperties", {}).get("app") != APP
                or int(metadata.get("size", -1)) != row["sizeBytes"]):
            raise Problem("The report was moved, removed or changed in Drive.", 409, "file_changed")
        if isinstance(files.store, DriveServiceStore):
            for file_id in (row["rootId"], row["reportsFolderId"], row["accountFolderId"],
                            row["folderId"], row["fileId"]):
                require_private(files.store.backend, file_id)
        data = files.store.content(row["fileId"])
        if len(data) != row["sizeBytes"] or hashlib.sha256(data).hexdigest() != row["sha256"]:
            raise Problem("The report changed in Drive.", 409, "file_changed")
        return Response(data, media_type=row["mimeType"], headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(row['storedName'])}",
        })

    return router
