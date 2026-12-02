"""Independent daily plans, including lossless upgrade of the old single-plan view."""

from datetime import datetime

from .domain import Revision, ServicePlanData
from .storage import digest, history_heads


def plan_status(data):
    return "scheduled" if data.get("active", True) else (
        "completed" if data.get("completedOn") else "cancelled"
    )


def plan_entry(revision):
    data = revision["data"]
    return {
        **data, "machineId": data.get("machineId") or "",
        "entityId": revision["entityId"], "revisionId": revision["id"], "status": plan_status(data),
    }


def schedule_key(data):
    return data["accountId"], data.get("machineId") or "", str(data["nextServiceOn"])


def duplicate_plan_dates(repo, transaction, revisions):
    from google.cloud.firestore_v1.base_query import FieldFilter

    existing, duplicates = {}, {}
    for raw in revisions:
        if raw["entityType"] != "service_plan" or not raw["data"].get("active", True):
            continue
        account, machine, day = schedule_key(raw["data"])
        if (account, day) not in existing:
            query = repo.namespace.collection("nextServicePlans").where(
                filter=FieldFilter("accountId", "==", account),
            ).where(filter=FieldFilter("nextServiceOn", "==", day)).order_by(
                "nextServiceOn",
            ).order_by("entityId")
            existing[account, day] = [item.to_dict() for item in query.stream(transaction=transaction)]
        if any(row["status"] == "scheduled" and (row.get("machineId") or "") == machine
               and row["entityId"] != raw["entityId"] for row in existing[account, day]):
            duplicates[raw["entityId"]] = day
    return duplicates


def consolidate_plans(revisions):
    groups, scheduled = {}, {}
    for raw in revisions:
        if raw["entityType"] == "service_plan":
            groups.setdefault(raw["entityId"], []).append(raw)
    for entity, versions in groups.items():
        heads = history_heads(versions)
        if len(heads) != 1:
            continue
        raw = next(raw for raw in versions if raw["id"] in heads)
        if not raw["data"].get("active", True):
            continue
        created = min(datetime.fromisoformat(version["createdAt"]) for version in versions)
        scheduled.setdefault(schedule_key(raw["data"]), []).append((created, entity, raw))
    added = []
    for plans in scheduled.values():
        ordered = sorted(plans, key=lambda value: value[:2])
        keeper = ordered[0][1]
        for _, _, raw in ordered[1:]:
            added.append({
                **raw, "id": "plan-deduplicate-" + digest([raw["id"], keeper]), "parents": [raw["id"]],
                "action": "consolidate_duplicate_plan",
                "reason": f"Duplicate scheduled date; retained plan {keeper}. "
                          "Original notes and history retained.",
                "fingerprint": digest(["consolidate_duplicate_plan", raw["id"], keeper]),
                "data": {**raw["data"], "active": False, "completedOn": None},
            })
    return [*revisions, *added]


def new_plan(parent, day, *, entity_id=None, action="schedule_service"):
    data = parent["data"]
    entity_id = entity_id or "plan-" + digest([parent["id"], str(day)])
    return Revision(
        id="plan-write-" + digest([parent["id"], entity_id, str(day)]),
        entityId=entity_id, entityType="service_plan", parents=[],
        createdAt=parent["createdAt"], actor=parent["actor"], action=action,
        fingerprint=digest([parent["fingerprint"], entity_id, str(day)]),
        data=ServicePlanData(
            accountId=data["accountId"], machineId=data.get("machineId") or None,
            machineName=data.get("machineName", ""), nextServiceOn=day,
            suggestion=data.get("suggestion", ""),
        ).model_dump(mode="json"),
    ).model_dump(mode="json")


def additional_plans(repo, revision, dates):
    if revision["entityType"] == "service_plan":
        return [new_plan(revision, day) for day in dates]
    if revision["entityType"] != "service_record":
        return []
    data = revision["data"]
    old = repo._revision(revision["parents"][0])["data"] if revision["parents"] else {}
    if (data["status"] == "completed" and not data["discarded"] and data.get("nextServiceOn")
            and (old.get("status") != "completed" or old.get("nextServiceOn") != data["nextServiceOn"])):
        return [new_plan(revision, data["nextServiceOn"])]
    return []


def upgrade_legacy_plans(revisions):
    from .firestore_storage import projection
    from .service_records import current_plan

    groups = {}
    for raw in revisions:
        groups.setdefault(raw["entityId"], []).append(raw)
    targets = {}
    current = {}
    for entity, versions in groups.items():
        heads = history_heads(versions)
        if len(heads) != 1:
            continue
        raw = next(raw for raw in versions if raw["id"] in heads)
        current[entity] = raw
        if (raw["entityType"] == "service_record" or raw["entityType"] == "service_plan"
                and entity.startswith("service-plan-")):
            row = projection(versions)
            targets.setdefault(row["serviceTarget"], []).append(row)
    added = []
    for target, rows in targets.items():
        plan = current_plan(rows)
        if plan and plan.get("nextServiceOn") and plan.get("source") != "manual":
            entity_id = "legacy-plan-" + target
            if entity_id not in groups:
                added.append(new_plan(current[plan["entityId"]], plan["nextServiceOn"],
                                      entity_id=entity_id, action="preserve_legacy_plan"))
        for row in rows:
            if row["kind"] != "service_plan" or not row.get("active"):
                continue
            if plan and plan["entityId"] == row["entityId"]:
                continue
            raw = current[row["entityId"]]
            added.append({
                **raw, "id": "plan-upgrade-" + digest(raw["id"]), "parents": [raw["id"]],
                "action": "preserve_superseded_plan",
                "reason": "Already superseded before independent planning.",
                "fingerprint": digest(["preserve_superseded_plan", raw["id"]]),
                "data": {**raw["data"], "active": False},
            })
    return [*revisions, *added]
