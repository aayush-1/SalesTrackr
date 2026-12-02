"""Revisioned service work and independent daily service plans."""

from datetime import date, datetime

from fastapi import APIRouter, Query, Request

from .domain import (
    DiscardChange,
    Identifier,
    Problem,
    ServiceData,
    ServiceFields,
    ServicePlanData,
    ServicePlanFields,
    ServicePlansCreate,
    ServicePlanStatusChange,
    ServiceStageChange,
    Write,
    now,
    today,
)
from .storage import digest


def target_key(account_id, machine_id):
    return digest([account_id, machine_id or ""])


def manual_plan_id(account_id, machine_id):
    return "service-plan-" + target_key(account_id, machine_id)


def manual_plan_projection(raw):
    data = raw["data"]
    return {
        **data, "machineId": data.get("machineId") or "",
        "serviceTarget": target_key(data["accountId"], data.get("machineId")),
        "plannedAt": raw["createdAt"],
    }


def service_projection(raw):
    data = raw["data"]
    return {
        "accountId": data["accountId"], "machineId": data.get("machineId") or "",
        "status": data["status"], "finishedOn": data.get("finishedOn") or "",
        "completedAt": data.get("completedAt") or "", "discarded": data.get("discarded", False),
        "nextServiceOn": data.get("nextServiceOn"), "suggestion": data.get("suggestion", ""),
        "machineName": data.get("machineName", ""), "engineerIds": data.get("engineerIds", []),
        "startOn": data.get("startOn"), "issueType": data["issueType"], "coverage": data["coverage"],
        "serviceSearch": " ".join((data.get("machineName", ""), data.get("issueDescription", ""),
                                   raw["entityId"])).casefold(),
        "serviceTarget": target_key(data["accountId"], data.get("machineId")),
    }


def current_plan(rows):
    eligible = [row for row in rows if row.get("status") == "completed"
                and not row.get("discarded") and not row.get("conflicted")]
    row = max(eligible, key=lambda value: (
        value["finishedOn"], value["completedAt"], value["entityId"],
    )) if eligible else None
    manual = next((value for value in rows if value.get("kind") == "service_plan"
                   and value.get("active") and not value.get("conflicted")), None)
    if manual and (not row or datetime.fromisoformat(manual["plannedAt"])
                   > datetime.fromisoformat(row["completedAt"])):
        return {
            **{key: manual.get(key) for key in (
                "entityId", "accountId", "machineId", "machineName", "nextServiceOn", "suggestion",
            )},
            "finishedOn": row["finishedOn"] if row else None,
            "source": "manual", "revisionId": manual["heads"][0],
        }
    if not row:
        return None
    return {key: row.get(key) for key in (
        "entityId", "accountId", "machineId", "machineName", "finishedOn", "nextServiceOn", "suggestion",
    )}


def prepare_service_write(repo, revision):
    kind, data = revision["entityType"], revision["data"]
    if kind not in ("service_record", "service_attachment", "service_plan"):
        return revision, []
    checks = []

    def reference(entity_id, entity_kind):
        row = repo.current(entity_id, entity_kind)
        ref = repo.namespace.collection("entities").document(entity_id)
        checks.append((ref, {"heads": [row["id"]]}))
        return row["data"]

    old = repo._revision(revision["parents"][0])["data"] if revision["parents"] else None
    if kind == "service_attachment":
        service = reference(data["serviceRecordId"], "service_record")
        if service["discarded"]:
            raise Problem("Discarded service records are read-only.", 409, "discarded_record")
        if (service["accountId"], service.get("machineId")) != (data["accountId"], data.get("machineId")):
            raise Problem("The service file destination changed.", 409, "reference_changed")
        return revision, checks
    account = reference(data["accountId"], "account")
    if kind == "service_plan":
        if old and (old["accountId"], old.get("machineId")) != (data["accountId"], data.get("machineId")):
            raise Problem("Customer and machine are fixed for a plan. Cancel it and add a new plan.")
        machine = next((m for m in account.get("machines", []) if m["id"] == data.get("machineId")), None)
        if data.get("machineId") and not machine:
            raise Problem("Choose a machine belonging to this customer.")
        return {**revision, "data": {
            **data, "machineName": " - ".join(filter(None, (
                machine["name"], machine.get("serialNumber"),
            ))) if machine else "",
        }}, checks
    if old:
        if old["discarded"]:
            raise Problem("Discarded service records are read-only.", 409, "discarded_record")
        if old["accountId"] != data["accountId"]:
            raise Problem("A service record cannot be reassigned to another customer.")
        if old["fileRoutingLocked"] and (
            old.get("machineId") != data.get("machineId") or not data["fileRoutingLocked"]
        ):
            raise Problem("The machine is fixed after the first upload. Create a replacement service record.")
    machine = next((m for m in account.get("machines", []) if m["id"] == data.get("machineId")), None)
    if data.get("machineId") and not machine:
        raise Problem("Choose a machine belonging to this customer.")
    previous = {row["id"]: row for row in (old or {}).get("engineers", [])}
    snapshots = []
    for entity_id in data["engineerIds"]:
        engineer = reference(entity_id, "engineer")
        starting = old and old["status"] == "lead" and data["status"] != "lead"
        if not engineer["active"] and (entity_id not in previous or starting):
            raise Problem("Choose active engineers before starting or assigning this service.")
        snapshots.append(previous.get(entity_id) or {
            "id": entity_id, "name": engineer["name"], "engineerType": engineer["engineerType"],
        })
    data = ServiceData.model_validate({
        **data, "machineName": (
            old["machineName"] if old and old.get("machineId") == data.get("machineId") else
            " - ".join(filter(None, (machine["name"], machine.get("serialNumber")))) if machine else ""
        ), "engineers": snapshots,
    }).model_dump(mode="json")
    return {**revision, "data": data}, checks


def check_service_links(revisions):
    from .storage import history_heads

    groups = {}
    for row in revisions:
        groups.setdefault(row["entityId"], []).append(row)
    current = {
        entity: [row for row in rows if row["id"] in history_heads(rows)]
        for entity, rows in groups.items()
    }
    for rows in current.values():
        for row in rows:
            data, kind = row["data"], row["entityType"]
            if kind not in ("service_record", "service_attachment", "service_plan"):
                continue
            accounts = current.get(data["accountId"], [])
            if not accounts or any(account["entityType"] != "account" for account in accounts):
                raise ValueError("A service refers to a missing customer.")
            if data.get("machineId") and not any(
                machine["id"] == data["machineId"]
                for account in accounts for machine in account["data"].get("machines", [])
            ):
                raise ValueError("A service refers to a missing customer machine.")
            if kind == "service_record":
                if any(not current.get(key) or current[key][0]["entityType"] != "engineer"
                       for key in data["engineerIds"]):
                    raise ValueError("A service refers to a missing engineer.")
            elif kind == "service_attachment":
                services = current.get(data["serviceRecordId"], [])
                if not services or any(
                    service["entityType"] != "service_record"
                    or service["data"]["accountId"] != data["accountId"]
                    or service["data"].get("machineId") != data.get("machineId")
                    for service in services
                ):
                    raise ValueError("An attachment refers to a missing or different service.")


def require_services(repo, settings):
    if settings.storage_backend != "firestore":
        raise Problem("Service management requires the Firestore workspace.", 503, "services_unavailable")
    repo.sync()


def projected_page(repo, kind, order, matches, offset, limit, narrow=None, direction="DESCENDING"):
    from google.cloud.firestore_v1.base_query import FieldFilter

    query = repo._entities(kind).order_by(order, direction=direction).order_by(
        "entityId", direction=direction,
    )
    if narrow:
        query = query.where(filter=FieldFilter(*narrow))
    return scan_page(query, matches, offset, limit)


def scan_page(query, matches, offset, limit):
    items, total, cursor = [], 0, None
    while True:
        batch = list((query.start_after(cursor) if cursor else query).limit(200).stream())
        for item in batch:
            row = item.to_dict()
            if matches(row):
                if offset <= total < offset + limit:
                    items.append(row)
                total += 1
        if len(batch) < 200:
            break
        cursor = batch[-1]
    return items, total


def service_router(repo, settings, mutate):
    router = APIRouter(prefix="/api")

    def ready():
        require_services(repo, settings)

    def display(row):
        try:
            name = repo.current(row["data"]["accountId"], "account")["data"]["name"]
        except Problem:
            name = "Customer unavailable / conflicting"
        return {**row, "accountName": name}

    @router.get("/service-records/summary")
    def summary():
        from google.cloud.firestore_v1.base_query import FieldFilter

        with repo.lock:
            for _ in range(3):
                ready()
                before = repo.control.copy()
                counts = {}
                for view, status in (("leads", "lead"), ("in-progress", "in_progress"),
                                     ("completed", "completed"), ("discarded", "")):
                    query = repo._entities("service_record").where(
                        filter=FieldFilter("discarded", "==", view == "discarded"),
                    )
                    if status:
                        query = query.where(filter=FieldFilter("status", "==", status))
                    counts[view] = repo._count(query.order_by("status"))
                after = repo.workspace.get().to_dict()
                if all(before[key] == after[key] for key in ("generation", "sequence", "activeDataset")):
                    return {"counts": counts, **repo.metadata()}
            raise Problem("Services changed while loading counts. Refresh and try again.",
                          503, "service_summary_changed")

    @router.get("/service-records")
    def listing(
        search: str = "", accountId: str = "", machineId: str = "", engineerId: str = "",
        status: str = "", issueType: str = "", coverage: str = "", discarded: bool = False,
        dateBasis: str = "created", start: date | None = None, end: date | None = None,
        offset: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=200),
    ):
        with repo.lock:
            ready()
            if dateBasis not in ("created", "start", "finish") or start and end and start > end:
                raise Problem("Choose a valid date basis and date range.")
            accounts = {}

            def account_name(entity):
                if entity not in accounts:
                    accounts[entity] = display({"data": {"accountId": entity}})["accountName"]
                return accounts[entity]

            def matches(data):
                if data["discarded"] != discarded or any(
                    value and data[key] != value
                    for key, value in (("accountId", accountId), ("status", status),
                                       ("issueType", issueType), ("coverage", coverage))
                ):
                    return False
                if machineId and (data.get("machineId") or "common") != machineId:
                    return False
                if engineerId and engineerId not in data["engineerIds"]:
                    return False
                selected = {"created": data["serviceCreatedAt"][:10], "start": data["startOn"],
                            "finish": data["finishedOn"]}[dateBasis]
                if (start and (not selected or selected < start.isoformat())
                        or end and (not selected or selected > end.isoformat())):
                    return False
                return not search or search.strip().casefold() in (
                    account_name(data["accountId"]).casefold() + " " + data["serviceSearch"]
                )

            target = target_key(accountId, None if machineId == "common" else machineId)
            narrow = (("engineerIds", "array_contains", engineerId) if engineerId else
                      ("serviceTarget", "==", target)
                      if accountId and machineId else ("accountId", "==", accountId) if accountId else None)
            rows, total = projected_page(repo, "service_record", "serviceCreatedAt", matches,
                                         offset, limit, narrow)
            return {"items": [{**display(repo._revision(row["heads"][0])),
                               "serviceCreatedAt": row["serviceCreatedAt"]} for row in rows],
                    "total": total, **repo.metadata()}

    @router.post("/service-records")
    def create(body: Write[ServiceFields], request: Request):
        ready()
        return mutate("service_record", body, "create_service", request,
                      lambda _: service_data(body.data.model_dump()), create=True)

    def service_data(fields):
        # Reference validation below commits only server-owned identifying snapshots.
        engineers = [repo.current(key, "engineer") for key in fields["engineerIds"]]
        account = repo.current(fields["accountId"], "account")["data"]
        machine = next((m for m in account.get("machines", []) if m["id"] == fields.get("machineId")), None)
        return ServiceData.model_validate({
            **fields, "machineName": machine["name"] if machine else "",
            "engineers": [{"id": row["entityId"], "name": row["data"]["name"],
                           "engineerType": row["data"]["engineerType"]} for row in engineers],
        })

    @router.patch("/service-records/{entity_id}")
    def edit(entity_id: Identifier, body: Write[ServiceFields], request: Request):
        ready()
        check_id(entity_id, body)
        return mutate("service_record", body, "edit_service", request,
                      lambda old: service_data({**old, **body.data.model_dump()}))

    @router.post("/service-records/{entity_id}/stage")
    def stage(entity_id: Identifier, body: Write[ServiceStageChange], request: Request):
        ready()
        check_id(entity_id, body)

        def transform(old):
            target, current = body.data.status, old["status"]
            normal = (current, target) in (("lead", "in_progress"), ("in_progress", "completed"))
            if not normal and not body.data.reason:
                raise Problem("Enter a reason to correct a stage/date or reopen service.")
            if current == "lead" and target == "completed":
                raise Problem("Start service before completing it.")
            values = {**old, "status": target}
            for field in ("activities", "suggestion", "nextServiceOn"):
                if field in body.data.model_fields_set:
                    values[field] = getattr(body.data, field)
            if target == "lead":
                values.update(startOn=None, finishedOn=None, completedAt=None)
            else:
                values["startOn"] = body.data.startOn or old["startOn"] or today()
                values["finishedOn"] = (body.data.finishedOn or old["finishedOn"] or today()
                                        if target == "completed" else None)
                values["completedAt"] = ((old["completedAt"] or now()) if target == "completed" else None)
            return ServiceData.model_validate(values)

        return mutate("service_record", body, "service_stage", request, transform)

    @router.post("/service-records/{entity_id}/discard")
    def discard(entity_id: Identifier, body: Write[DiscardChange], request: Request):
        ready()
        check_id(entity_id, body)
        return mutate("service_record", body, "discard_service", request,
                      lambda old: ServiceData.model_validate({
                          **old, "discarded": True, "discardNote": body.data.reason,
                      }))

    @router.get("/service-records/{entity_id}/detail")
    def detail(entity_id: Identifier):
        with repo.lock:
            ready()
            row = repo.current(entity_id, "service_record")
            related = {"account": None, "engineers": [], "errors": []}
            try:
                related["account"] = repo.current(row["data"]["accountId"], "account")
            except Problem as error:
                related["errors"].append(error.message)
            for key in row["data"]["engineerIds"]:
                try:
                    related["engineers"].append(repo.current(key, "engineer"))
                except Problem as error:
                    related["errors"].append(error.message)
            return {"revision": display(row), "related": related, **repo.metadata()}

    @router.post("/next-service")
    def create_plans(body: Write[ServicePlansCreate], request: Request):
        ready()
        return mutate("service_plan", body, "create_service_plans", request,
                      lambda _: ServicePlanData(
                          accountId=body.data.accountId, machineId=body.data.machineId,
                          nextServiceOn=body.data.dates[0], suggestion=body.data.suggestion,
                      ), create=True)

    @router.patch("/next-service/{entity_id}")
    def edit_plan(entity_id: Identifier, body: Write[ServicePlanFields], request: Request):
        ready()
        check_id(entity_id, body)
        return mutate("service_plan", body, "edit_service_plan", request,
                      lambda old: ServicePlanData.model_validate({**old, **body.data.model_dump()}))

    @router.post("/next-service/{entity_id}/status")
    def plan_status(entity_id: Identifier, body: Write[ServicePlanStatusChange], request: Request):
        ready()
        check_id(entity_id, body)
        return mutate("service_plan", body, "service_plan_status", request,
                      lambda old: ServicePlanData.model_validate({
                          **old, "active": body.data.status == "scheduled",
                          "completedOn": today() if body.data.status == "completed" else None,
                      }))

    @router.get("/next-service")
    def next_service(
        accountId: str = "", machineId: str = "", due: str = "", status: str = "scheduled",
        start: date | None = None, end: date | None = None,
        offset: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=200),
    ):
        with repo.lock:
            ready()
            if due not in ("", "overdue", "today", "upcoming") or start and end and start > end:
                raise Problem("Choose a valid due-date filter.")
            if status not in ("scheduled", "completed", "cancelled", "all"):
                raise Problem("Choose a valid plan status.")
            before = repo.control.copy()
            from google.cloud.firestore_v1.base_query import FieldFilter

            query = repo.namespace.collection("nextServicePlans").where(
                filter=FieldFilter("nextServiceOn", ">", ""),
            ).order_by("nextServiceOn").order_by("entityId")
            if accountId:
                query = query.where(filter=FieldFilter("accountId", "==", accountId))
            if start:
                query = query.where(filter=FieldFilter("nextServiceOn", ">=", start.isoformat()))
            if end:
                query = query.where(filter=FieldFilter("nextServiceOn", "<=", end.isoformat()))

            def matches(row):
                day = row.get("nextServiceOn")
                if not day or accountId and row["accountId"] != accountId:
                    return False
                if status != "all" and row["status"] != status:
                    return False
                if machineId and (row["machineId"] or "common") != machineId:
                    return False
                state = "overdue" if day < today().isoformat() else (
                    "today" if day == today().isoformat() else "upcoming"
                )
                if due and due != state or start and day < start.isoformat() or end and day > end.isoformat():
                    return False
                row["due"] = state
                return True

            rows, total = scan_page(query, matches, offset, limit)
            for row in rows:
                row["accountName"] = display({"data": row})["accountName"]
            after = repo.workspace.get().to_dict()
            if any(before[key] != after[key] for key in ("generation", "sequence", "activeDataset")):
                raise Problem("Service plans changed while loading. Refresh and retry.",
                              503, "service_plans_changed")
            return {"items": rows, "total": total, "sequence": before["sequence"], **repo.metadata()}

    return router


def check_id(entity_id, body):
    if entity_id != body.entityId:
        raise Problem("The request identifier does not match the service.")
