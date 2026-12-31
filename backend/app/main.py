import logging
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Literal
from uuid import uuid4

from fastapi import Depends, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from google.api_core.exceptions import Aborted, GoogleAPICallError
from pydantic import BaseModel, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

from .access import AccessStore, access_router, allowed, can_prepare, customer_lookup, denied
from .account_import import MAX_REQUEST as MAX_IMPORT_REQUEST
from .account_import import ImportUpload, preview_upload
from .auth import authenticate, protect_mutation
from .backups import BACKUP_RETENTION, MAX_ARCHIVE, BackupManager
from .config import Settings
from .countries import COUNTRY_CATALOG
from .demo import seed
from .domain import (
    MODELS,
    AccountData,
    AccountInput,
    ContactData,
    DiscardChange,
    FeedbackChange,
    FollowUp,
    Identifier,
    NewRecord,
    PaymentChange,
    Prepare,
    Problem,
    ProductNotesChange,
    RecordData,
    RecordFields,
    Resolution,
    Revision,
    StageChange,
    Write,
    add_followup,
    discard_record,
    feedback_change,
    now,
    payment_change,
    stage_change,
    today,
)
from .engineers import engineer_router
from .firestore_storage import FirestoreRepository
from .manufacturing_api import manufacturing_router
from .queries import (
    VIEWS,
    account_city_options,
    account_filters_match,
    account_matches,
    account_name_key,
    matches,
    query_records,
)
from .record_cleanup import CleanupWrite, RecordCleanup
from .sales_parts import sales_parts_router
from .service_files import CONTENT_PATH, MAX_UPLOAD, service_files_router
from .service_records import service_router
from .shared_backups import ManufacturingRecoveryView, SharedBackupManager
from .storage import DriveBackend, LocalBackend, Repository, digest
from .timing import save_timing, timed_lock, timed_phase

logger = logging.getLogger(__name__)
STATIC = Path(__file__).resolve().parents[2] / "frontend" / "dist"


def create_app(settings: Settings | None = None, repository: Repository | None = None):
    settings = settings or Settings.load()
    if settings.manufacturing_enabled:
        settings.validate_manufacturing()
    repo = repository or (
        FirestoreRepository(settings)
        if settings.storage_backend == "firestore"
        else Repository(
            LocalBackend(settings.data_dir)
            if settings.mode == "demo"
            else DriveBackend(settings.token_json, settings.root_id)
        )
    )
    indexed = isinstance(repo, FirestoreRepository)
    recovery = (
        (
            SharedBackupManager(repo, settings)
            if settings.manufacturing_enabled else BackupManager(repo, settings)
        )
        if indexed else None
    )
    cleanup = RecordCleanup(repo, recovery) if indexed else None

    @asynccontextmanager
    async def lifespan(app):
        if settings.mode == "demo":
            repo.sync(force=True)
            if settings.seed_demo:
                seed(repo)
        yield

    store = AccessStore(settings, repo)

    def authorize(request: Request):
        if not request.scope["path"].startswith("/api/"):
            return
        request.state.policy = store.read()
        request.state.grants = request.state.policy.grants(request.state.actor)
        if not allowed(request, request.state.grants):
            denied()

    app = FastAPI(
        title="SalesTrackr API", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None,
        dependencies=[Depends(authorize)],
    )
    app.include_router(access_router(store))
    app.state.repo = repo
    app.state.recovery = recovery
    app.include_router(manufacturing_router(
        settings, lambda: ManufacturingRecoveryView(recovery),
    ))

    @app.exception_handler(GoogleAPICallError)
    async def database_handler(request, error):
        logger.error("Firestore request failed: %s", type(error).__name__)
        return JSONResponse(
            {"error": {
                "code": "database_unavailable",
                "message": "The database request could not be confirmed. Retry the same action.",
            }},
            status_code=503,
        )

    @app.exception_handler(ValueError)
    async def transaction_retry_handler(request, error):
        if not isinstance(error.__cause__, Aborted):
            raise error
        return await database_handler(request, error.__cause__)

    @app.exception_handler(Problem)
    async def problem_handler(request, error):
        return JSONResponse(
            {"error": {"code": error.code, "message": error.message}}, status_code=error.status
        )

    @app.exception_handler(RequestValidationError)
    @app.exception_handler(ValidationError)
    async def validation_handler(request, error):
        details = [{"field": ".".join(map(str, e["loc"])), "message": e["msg"]} for e in error.errors()]
        return JSONResponse(
            {
                "error": {
                    "code": "validation",
                    "message": "; ".join(e["message"] for e in details),
                    "fields": details,
                }
            },
            status_code=422,
        )

    @app.middleware("http")
    async def access(request: Request, call_next):
        try:
            if request.url.path != "/healthz":
                request.state.actor = await run_in_threadpool(authenticate, request, settings)
                protect_mutation(request, settings)
                if request.method not in ("GET", "HEAD", "OPTIONS"):
                    limit = (
                        MAX_IMPORT_REQUEST if request.url.path == "/api/accounts/import/preview"
                        else MAX_ARCHIVE if request.url.path in (
                            "/api/backups/inspect", "/api/backups/restore",
                            "/api/manufacturing/backups/inspect", "/api/manufacturing/backups/restore",
                        )
                        else MAX_UPLOAD
                        if request.method == "PUT" and CONTENT_PATH.fullmatch(request.url.path)
                        else 128_000
                    )
                    parts, size = [], 0
                    async for part in request.stream():
                        size += len(part)
                        if size > limit:
                            raise Problem("Request is too large.", 413, "request_size")
                        parts.append(part)
                    # Preserve Starlette's body cache for the downstream request parser.
                    request._body = b"".join(parts)
            response = await call_next(request)
        except Problem as error:
            response = await problem_handler(request, error)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
        )
        if request.url.path.startswith("/api"):
            response.headers["Cache-Control"] = "no-store"
        return response

    def metadata():
        if indexed:
            return repo.metadata()
        conflicts = len(repo.conflicts())
        return {
            "syncedAt": repo.synced_at,
            "conflictCount": conflicts,
            "complete": not conflicts and not repo.error,
            "generation": None,
            "storageBackend": "drive",
        }

    def validate_references(kind, data):
        if kind == "record" and data.get("parts") and not indexed:
            raise Problem("Catalog parts require the shared Firestore workspace.", 503, "parts_unavailable")
        if kind in ("record", "contact"):
            repo.current(data["accountId"], "account")
        if kind == "record" and data.get("contactId"):
            contact = repo.current(data["contactId"], "contact")
            if contact["data"]["accountId"] != data["accountId"]:
                raise Problem("Choose a contact belonging to this account.")

    def record_relations(data):
        related = {"account": None, "contact": None, "errors": {}}
        for kind in ("account", "contact"):
            entity_id = data.get(f"{kind}Id")
            if entity_id:
                try:
                    related[kind] = repo.current(entity_id, kind)
                except Problem as error:
                    related["errors"][kind] = error.message
        return related

    def saved_response(result):
        revision = result["revision"]
        return {
            **result,
            **metadata(),
            "revisionIsCurrent": (
                repo.is_current(revision) if indexed
                else repo.heads.get(revision["entityId"]) == {revision["id"]}
            ),
            **({"related": record_relations(revision["data"])} if revision["entityType"] == "record" else {}),
        }

    def mutate(kind, write, action, request, transform, create=False):
        with save_timing(kind, action), timed_lock(repo.lock):
            if indexed:
                result = repo.mutate(
                    kind, write, action, request.state.actor, transform, create,
                    request.headers.get("x-salestrackr-generation"),
                )
                return saved_response(result)
            with timed_phase("syncBeforeMs"):
                repo.sync(force=True)
            fingerprint = digest({"kind": kind, "action": action, "write": write.model_dump(mode="json")})
            prior = repo.prior_write(write.writeId, fingerprint, request.state.actor, write.entityId)
            if prior:
                return saved_response({"revision": prior, "warning": None})
            old = None if create else repo.current(write.entityId, kind)
            if create and (write.baseRevision is not None or write.entityId in repo.heads):
                raise Problem("That record already exists.", 409, "record_exists")
            if old and write.baseRevision != old["id"]:
                raise Problem("This record changed. Refresh before editing.", 409, "stale_edit")
            if kind == "record" and old and old["data"].get("discarded", False):
                raise Problem("Discarded sales records are read-only.", 409, "discarded_record")
            data = transform(old["data"] if old else None).model_dump(mode="json")
            validate_references(kind, data)
            if kind == "account" and create:
                name_key = account_name_key(data["name"])
                if any(
                    row["entityType"] == "account"
                    and account_name_key(row["data"]["name"]) == name_key
                    for row in repo.head_data.values()
                ):
                    raise Problem(
                        "An account with this company name already exists. "
                        "Use the existing account instead of creating a duplicate.",
                        409, "account_exists",
                    )
            if kind == "contact" and old and old["data"]["accountId"] != data["accountId"]:
                raise Problem("Contacts cannot be reassigned to another account.")
            if kind == "record" and old and old["data"]["accountId"] != data["accountId"]:
                raise Problem("A sales record cannot be reassigned to another account.")
            revision = Revision(
                id=write.writeId,
                entityId=write.entityId,
                entityType=kind,
                parents=[old["id"]] if old else [],
                createdAt=now(),
                actor=request.state.actor,
                action=action,
                reason=getattr(write.data, "reason", ""),
                fingerprint=fingerprint,
                data=data,
            )
            result = repo.commit(revision.model_dump(mode="json"))
            if kind == "account":
                duplicates = [
                    r
                    for r in repo.list("account")
                    if r["entityId"] != write.entityId
                    and account_name_key(r["data"]["name"]) == account_name_key(data["name"])
                ]
                if duplicates:
                    result["warning"] = "Saved. Another account has the same name; check for duplicates."
            return saved_response(result)

    app.include_router(sales_parts_router(repo, settings, mutate))
    app.include_router(engineer_router(repo, settings, mutate))
    app.include_router(service_router(repo, settings, mutate))
    app.include_router(service_files_router(repo, settings, mutate))

    @app.get("/healthz")
    def health():
        return {"status": "ok"}

    @app.get("/api/me")
    def me(request: Request):
        identity = {"email": request.state.actor, "mode": settings.mode, **request.state.grants}
        if not identity["permissions"]:
            return identity
        with repo.lock:
            if indexed:
                repo.sync()
            return {
                **identity, "today": today().isoformat(),
                "storageBackend": "firestore" if indexed else "drive",
                "generation": repo.generation if indexed else None,
                "manufacturingEnabled": settings.manufacturing_enabled,
            }

    @app.get("/api/status")
    def status():
        with repo.lock:
            try:
                repo.sync(force=True)
            except Problem as error:
                return {"mode": settings.mode, **metadata(), "error": error.message}
            return {"mode": settings.mode, **metadata(), "error": repo.error}

    def require_recovery():
        if recovery is None:
            raise Problem(
                "Backup recovery becomes available after Firestore migration.", 409, "migration_required"
            )
        return recovery

    class BackupWrite(BaseModel):
        writeId: Identifier

    class BackupPreference(BaseModel):
        weeklyEnabled: bool

    def backup_permissions(request, status):
        owner = request.state.grants["isOwner"]
        return {
            **status, "manufacturingEnabled": settings.manufacturing_enabled,
            "canRestore": owner and status["canRestore"],
            "canSchedule": status["canRestore"] and (settings.mode != "demo" or owner),
        }

    @app.get("/api/settings/backup-recovery")
    def recovery_settings(request: Request):
        if recovery:
            return backup_permissions(request, recovery.status(request.state.actor))
        return {
            "mode": settings.mode, "storageBackend": "drive",
            "location": "Current Drive-compatible storage; Firestore migration not activated",
            "folderUrl": None,
            "schedule": {
                "enabled": False, "active": False,
                "weekday": "Sunday", "time": "02:00", "timezone": "Asia/Kolkata",
            },
            "retention": BACKUP_RETENTION, "backups": [], "lastBackupAt": None, "lastError": None,
            "canBackup": False, "canRestore": False, "canSchedule": False, "generation": None,
            "manufacturingEnabled": settings.manufacturing_enabled,
        }

    @app.post("/api/settings/backup-recovery")
    def recovery_preference(body: BackupPreference, request: Request):
        if settings.mode == "demo" and not request.state.grants["isOwner"]:
            denied()
        return backup_permissions(
            request, require_recovery().preference(body.weeklyEnabled, request.state.actor),
        )

    @app.get("/api/settings/record-cleanup")
    def cleanup_records(request: Request):
        if cleanup is None:
            return {
                "items": [], "total": 0, "generation": None, "canDelete": False,
                "pending": None, "cleanupInProgress": False, "lastError": None,
            }
        with repo.lock:
            return cleanup.listing(request.state.actor)

    @app.post("/api/settings/record-cleanup")
    def delete_cleanup_records(body: CleanupWrite, request: Request):
        require_recovery()
        with repo.lock:
            return cleanup.delete(body, request.state.actor, request.headers.get("x-salestrackr-generation"))

    @app.post("/api/backups")
    def create_backup(body: BackupWrite, request: Request):
        return {"backup": require_recovery().backup(body.writeId, request.state.actor)}

    @app.get("/api/backups/{backup_id}/download")
    def download_backup(backup_id: str):
        data, _ = require_recovery().get(backup_id)
        extension = "zip" if data.startswith(b"PK") else "json"
        return Response(
            data, media_type=f"application/{extension}",
            headers={"Content-Disposition": f'attachment; filename="SalesTrackr-{backup_id}.{extension}"'},
        )

    async def recovery_input(request):
        manager = require_recovery()
        manager.require_admin(request.state.actor)
        if request.headers.get("content-type", "").split(";")[0] == "application/zip":
            return await request.body(), None, {}
        try:
            body = await request.json()
            data, row = await run_in_threadpool(manager.get, body.get("backupId"))
            return data, row, body
        except (ValueError, AttributeError, TypeError):
            raise Problem(
                "Select a saved backup or upload a backup file.", 422, "invalid_backup",
            ) from None

    @app.post("/api/backups/inspect")
    async def inspect_backup(request: Request):
        data, row, _ = await recovery_input(request)
        return await run_in_threadpool(
            require_recovery().inspect, data, request.state.actor, row,
        )

    @app.post("/api/backups/restore")
    async def restore_backup(request: Request):
        if request.headers.get("content-type", "").split(";")[0] != "application/zip":
            try:
                body = await request.json()
                result = await run_in_threadpool(
                    require_recovery().completed_restore, body.get("backupId"), body.get("writeId"),
                    request.state.actor, body.get("confirmation"),
                )
                if result:
                    return result
            except (ValueError, AttributeError, TypeError):
                raise Problem(
                    "Select a saved backup or upload a backup file.", 422, "invalid_backup",
                ) from None
        data, _, body = await recovery_input(request)
        return await run_in_threadpool(
            require_recovery().restore, data, request.state.actor,
            body.get("previewToken") or request.headers.get("x-salestrackr-restore-token", ""),
            body.get("confirmation") or request.headers.get("x-salestrackr-restore-confirm", ""),
            body.get("writeId") or request.headers.get("x-salestrackr-write-id"),
        )

    @app.post("/api/writes/prepare")
    def prepare(body: Prepare, request: Request):
        if not can_prepare(body, request.state.grants):
            denied()
        with save_timing(body.entityType, "prepare"), timed_lock(repo.lock):
            with timed_phase("syncBeforeMs"):
                repo.sync()
            if indexed:
                repo.check_generation(request.headers.get("x-salestrackr-generation"))
            if body.entityId:
                # Preparation is also permitted for a record awaiting conflict resolution.
                if not (repo.exists(body.entityId) if indexed else body.entityId in repo.heads):
                    raise Problem("Record not found.", 404, "not_found")
            return {"writeId": uuid4().hex, "entityId": body.entityId or repo.backend.allocate()}

    def account_page(search, city, state, country, offset, limit, market):
        if indexed:
            return repo.query_accounts(
                search, offset, limit, city=city, state=state, country=country, market=market,
            )
        rows = sorted(
            (r for r in repo.list("account")
             if account_filters_match(r["data"], search, city, state, country, market)),
            key=lambda r: (r["data"]["name"].casefold(), r["entityId"]),
        )
        return {"items": rows[offset:offset + limit], "total": len(rows)}

    @app.get("/api/accounts")
    def accounts(
        request: Request,
        search: str = "", city: str = "", state: str = "",
        country: str = Query("", max_length=200),
        market: Literal["", "domestic", "international", "unassigned"] = "",
        offset: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=200),
    ):
        with repo.lock:
            repo.sync()
            page = account_page(search, city, state, country, offset, limit, market)
            return {**page, "items": [customer_lookup(row, request.state.grants) for row in page["items"]],
                    **metadata()}

    @app.get("/api/accounts/countries")
    def account_countries():
        return COUNTRY_CATALOG

    @app.get("/api/accounts/cities")
    def saved_account_cities(
        country: str = Query("", max_length=200), state: str = Query("", max_length=200),
    ):
        with repo.lock:
            repo.sync()
            cities = (
                repo.query_account_cities(country, state) if indexed
                else account_city_options([row["data"] for row in repo.list("account")], country, state)
            )
            return {"cities": cities, **metadata()}

    @app.get("/api/accounts/pdf")
    def accounts_report(
        search: str = "", city: str = "", state: str = "", country: str = Query("", max_length=200),
        market: Literal["", "domestic", "international", "unassigned"] = "",
    ):
        from .parts_pdf import MAX_REPORT_ROWS, accounts_pdf

        with repo.lock:
            repo.sync(force=True)
            before = dict(repo.control) if indexed else None
            if indexed:
                repo.check_generation(before["generation"])
            if not metadata()["complete"]:
                raise Problem(
                    "Accounts or contacts may be incomplete. Resolve conflicts and refresh before exporting.",
                    409, "report_incomplete",
                )
            result = account_page(search, city, state, country, 0, MAX_REPORT_ROWS + 1, market)
            if result["total"] > MAX_REPORT_ROWS:
                raise Problem("Too many accounts for one PDF. Narrow the filters.", 413, "report_size")
            contacts = (
                {row["entityId"]: repo.query_contacts(row["entityId"]) for row in result["items"]}
                if indexed else {}
            )
            if not indexed:
                for contact in repo.list("contact"):
                    contacts.setdefault(contact["data"]["accountId"], []).append(contact)
            content = accounts_pdf(
                [f"Company search: {search.strip() or 'All companies'}",
                 f"City: {city.strip() or 'All cities'}", f"State: {state.strip() or 'All states'}",
                 f"Country: {country.strip() or 'All countries'}",
                 *([f"Market: {market.title()}"] if market else [])],
                result["items"], contacts,
            )
            if indexed:
                after = repo.workspace.get().to_dict()
                if after.get("maintenance") or any(
                    before[key] != after[key] for key in ("generation", "sequence", "activeDataset")
                ):
                    raise Problem(
                        "Accounts or contacts changed while preparing the PDF. Download again.",
                        409, "report_changed",
                    )
            return Response(content, media_type="application/pdf", headers={
                "Content-Disposition": 'attachment; filename="accounts.pdf"',
            })

    @app.post("/api/accounts")
    def create_account(body: Write[AccountInput], request: Request):
        data = body.data.model_dump()
        if "country" not in body.data.model_fields_set:
            data["country"] = "India"
        return mutate(
            "account", body, "create_account", request,
            lambda _: AccountData(**data), create=True,
        )

    @app.post("/api/accounts/import/preview")
    def preview_account_import(body: ImportUpload, request: Request):
        with repo.lock:
            repo.sync(force=True)
            if indexed:
                repo.check_generation(request.headers.get("x-salestrackr-generation"))
            if not metadata()["complete"]:
                raise Problem(
                    "Resolve conflicts and refresh before importing accounts.", 409, "import_incomplete",
                )
            names = {account_name_key(row["data"]["name"]) for row in repo.list("account")}
            return {**preview_upload(body, names), **metadata()}

    @app.get("/api/accounts/matches")
    def matching_accounts(name: str = Query("", max_length=200), exclude: str | None = None):
        with repo.lock:
            repo.sync()
            return {
                "name": name.strip(),
                **(
                    repo.matching_accounts(name.strip(), exclude) if indexed
                    else account_matches(repo.head_data.values(), name.strip(), exclude=exclude)
                ),
                **metadata(),
            }

    @app.patch("/api/accounts/{entity_id}")
    def edit_account(entity_id: str, body: Write[AccountInput], request: Request):
        require_id(entity_id, body.entityId)
        data = body.data.model_dump()
        if "country" not in body.data.model_fields_set:
            data.pop("country")
        return mutate("account", body, "edit_account", request, lambda old: AccountData.model_validate({
            **old, **data,
        }))

    @app.get("/api/contacts")
    def contacts(accountId: str):
        with repo.lock:
            repo.sync()
            return {
                "items": (
                    repo.query_contacts(accountId) if indexed
                    else [r for r in repo.list("contact") if r["data"]["accountId"] == accountId]
                ),
                **metadata(),
            }

    @app.post("/api/contacts")
    def create_contact(body: Write[ContactData], request: Request):
        return mutate("contact", body, "create_contact", request, lambda _: body.data, create=True)

    @app.patch("/api/contacts/{entity_id}")
    def edit_contact(entity_id: str, body: Write[ContactData], request: Request):
        require_id(entity_id, body.entityId)
        return mutate("contact", body, "edit_contact", request, lambda _: body.data)

    def record_page(view, search, account_id, stage, date_basis, start, end, due, offset, limit):
        if indexed:
            return repo.query_records(
                view, search, account_id, stage, date_basis, start, end, due, offset, limit,
            )
        account_data = {r["entityId"]: r["data"] for r in repo.list("account")}
        return query_records(
            repo.list("record"), account_data,
            view, search, account_id, stage, date_basis, start, end, due, offset, limit,
        )

    @app.get("/api/records/orders/pdf")
    def orders_report(
        search: str = "", accountId: str | None = None,
        stage: str | None = None, dateBasis: str | None = None,
        start: date | None = None, end: date | None = None, due: str = "all",
    ):
        from .parts_pdf import MAX_REPORT_ROWS, orders_pdf

        with repo.lock:
            repo.sync(force=True)
            before = dict(repo.control) if indexed else None
            if indexed:
                repo.check_generation(before["generation"])
            if not metadata()["complete"]:
                raise Problem(
                    "Sales or accounts may be incomplete. Resolve conflicts and refresh before exporting.",
                    409, "report_incomplete",
                )
            result = record_page(
                "orders", search, accountId, stage, dateBasis, start, end, due, 0, MAX_REPORT_ROWS + 1,
            )
            if result["total"] > MAX_REPORT_ROWS:
                raise Problem("Too many orders for one PDF. Narrow the filters.", 413, "report_size")
            filters = [
                f"Search: {search or 'All orders'}",
                f"Lead acquired: {start.isoformat() if start else 'Any date'}"
                f" to {end.isoformat() + ' (exclusive)' if end else 'Any date'}",
            ]
            if accountId:
                filters.append(f"Account: {repo.current(accountId, 'account')['data']['name']}")
            content = orders_pdf(filters, result["items"])
            if indexed:
                after = repo.workspace.get().to_dict()
                if after.get("maintenance") or any(
                    before[key] != after[key] for key in ("generation", "sequence", "activeDataset")
                ):
                    raise Problem(
                        "Sales or accounts changed while preparing the PDF. Download again.",
                        409, "report_changed",
                    )
            return Response(content, media_type="application/pdf", headers={
                "Content-Disposition": 'attachment; filename="order-in-hand.pdf"',
                "Cache-Control": "no-store",
            })

    @app.get("/api/records")
    def records(
        view: str = "all",
        search: str = "",
        accountId: str | None = None,
        stage: str | None = None,
        dateBasis: str | None = None,
        start: date | None = None,
        end: date | None = None,
        due: str = "all",
        offset: int = Query(0, ge=0),
        limit: int = Query(50, ge=1, le=200),
    ):
        with repo.lock:
            repo.sync()
            return {
                **record_page(
                    view, search, accountId, stage, dateBasis, start, end, due, offset, limit,
                ),
                **metadata(),
            }

    @app.post("/api/records")
    def create_record(body: Write[NewRecord], request: Request):
        def transform(_):
            values = body.data.model_dump(exclude={"acquiredOn"})
            return RecordData(
                **values, workflowVersion=3, stageDates={"new_lead": body.data.acquiredOn or today()},
                inventoryTracked=indexed and settings.manufacturing_enabled,
            )

        return mutate("record", body, "create_record", request, transform, create=True)

    @app.get("/api/records/{entity_id}/detail")
    def record_detail(entity_id: str):
        with repo.lock:
            repo.sync(force=True)
            revision = repo.current(entity_id, "record")
            return {"revision": revision, "related": record_relations(revision["data"]), **metadata()}

    @app.patch("/api/records/{entity_id}")
    def edit_record(entity_id: str, body: Write[RecordFields], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "edit_record",
            request,
            lambda old: RecordData.model_validate(
                {
                    **old,
                    **body.data.model_dump(),
                }
            ),
        )

    @app.patch("/api/records/{entity_id}/product-notes")
    def edit_product_notes(entity_id: str, body: Write[ProductNotesChange], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "edit_product_notes",
            request,
            lambda old: RecordData.model_validate({**old, "productNotes": body.data.productNotes}),
        )

    @app.post("/api/records/{entity_id}/discard")
    def discard(entity_id: str, body: Write[DiscardChange], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "discard_record",
            request,
            lambda old: discard_record(RecordData.model_validate(old), body.data),
        )

    @app.post("/api/records/{entity_id}/stage")
    def stage(entity_id: str, body: Write[StageChange], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "stage",
            request,
            lambda old: stage_change(RecordData.model_validate(old), body.data),
        )

    @app.post("/api/records/{entity_id}/payment")
    def payment(entity_id: str, body: Write[PaymentChange], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "payment",
            request,
            lambda old: payment_change(RecordData.model_validate(old), body.data),
        )

    @app.post("/api/records/{entity_id}/followups")
    def followup(entity_id: str, body: Write[FollowUp], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "followup",
            request,
            lambda old: add_followup(RecordData.model_validate(old), body.data),
        )

    @app.post("/api/records/{entity_id}/feedback")
    def feedback(entity_id: str, body: Write[FeedbackChange], request: Request):
        require_id(entity_id, body.entityId)
        return mutate(
            "record",
            body,
            "feedback",
            request,
            lambda old: feedback_change(RecordData.model_validate(old), body.data),
        )

    @app.get("/api/dashboard")
    def dashboard():
        with repo.lock:
            repo.sync()
            if indexed:
                return {"counts": repo.control["dashboard"], **metadata()}
            rows = repo.list("record")
            counts = {view: sum(matches(r["data"], view) for r in rows) for view in VIEWS}
            return {"counts": counts, **metadata()}

    @app.get("/api/conflicts")
    def conflicts():
        with repo.lock:
            repo.sync(force=True)
            return {"items": repo.conflicts(), **metadata()}

    @app.post("/api/entities/{kind}/{entity_id}/resolve")
    def resolve(kind: str, entity_id: str, body: Resolution, request: Request):
        require_kind(kind)
        if kind in ("sent_part", "service_attachment"):
            raise Problem("Correct delivery history through its manual entry or sales record.")
        with save_timing(kind, "resolve_conflict"), timed_lock(repo.lock):
            if indexed:
                result = repo.resolve(
                    kind, entity_id, body, request.state.actor,
                    request.headers.get("x-salestrackr-generation"),
                )
                return {**result, **metadata()}
            with timed_phase("syncBeforeMs"):
                repo.sync(force=True)
            fingerprint = digest(
                {"kind": kind, "entityId": entity_id, "resolution": body.model_dump(mode="json")}
            )
            prior = repo.prior_write(body.writeId, fingerprint, request.state.actor, entity_id)
            if prior:
                return {"revision": prior, "warning": None, **metadata()}
            heads = repo.heads.get(entity_id, set())
            if heads != set(body.parents) or len(heads) < 2 or body.selectedRevision not in heads:
                raise Problem(
                    "The conflicting versions changed. Refresh and review them again.", 409, "stale_edit"
                )
            chosen = repo.head_data[body.selectedRevision]
            if chosen["entityType"] != kind:
                raise Problem("Wrong entity type.")
            data = MODELS[kind].model_validate(chosen["data"]).model_dump(mode="json")
            validate_references(kind, data)
            revision = Revision(
                id=body.writeId,
                entityId=entity_id,
                entityType=kind,
                parents=sorted(heads),
                createdAt=now(),
                actor=request.state.actor,
                action="resolve_conflict",
                reason=body.reason,
                fingerprint=fingerprint,
                data=data,
            )
            return {**repo.commit(revision.model_dump(mode="json")), **metadata()}

    @app.get("/api/entities/{kind}/{entity_id}")
    def detail(kind: str, entity_id: str):
        require_kind(kind)
        with repo.lock:
            repo.sync(force=True)
            return {"revision": repo.current(entity_id, kind), **metadata()}

    @app.get("/api/entities/{kind}/{entity_id}/history")
    def history(kind: str, entity_id: str, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=50)):
        require_kind(kind)
        with repo.lock:
            repo.sync()
            if indexed:
                return {**repo.history_page(entity_id, kind, offset, limit), **metadata()}
            entries = repo.history(entity_id)
            if not entries or entries[0]["entityType"] != kind:
                raise Problem("Record not found.", 404, "not_found")
            saved = {raw["id"]: raw for raw in repo.read_history(entity_id)}
            versions = [saved[entry["id"]] for entry in entries[offset : offset + limit]]
            return {"items": versions, "total": len(entries)}

    @app.get("/{path:path}")
    def frontend(path: str):
        if path == "api" or path.startswith("api/"):
            raise Problem("API endpoint not found.", 404, "not_found")
        file = (STATIC / path).resolve()
        if not file.is_relative_to(STATIC.resolve()):
            raise Problem("Not found.", 404, "not_found")
        if file.is_file():
            return FileResponse(file)
        if "." in Path(path).name:
            raise Problem("Asset not found.", 404, "not_found")
        if not (STATIC / "index.html").exists():
            raise Problem(
                "UI not built. Run npm --prefix frontend run build, or use the Vite dev URL.",
                503,
                "ui_missing",
            )
        return FileResponse(STATIC / "index.html")

    return app


def require_id(path_id, body_id):
    if path_id != body_id:
        raise Problem("Path and record ID do not match.")


def require_kind(kind):
    if kind not in MODELS:
        raise Problem("Unknown entity type.", 404, "not_found")
