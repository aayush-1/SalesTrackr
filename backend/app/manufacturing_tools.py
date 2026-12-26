from typing import Literal

from fastapi import APIRouter, Query, Request
from pydantic import Field

from .domain import Identifier, Model, Name, Problem, Text
from .manufacturing_domain import Command

ToolCategory = Literal["gauge", "fixture", "die", "other"]


class Tool(Model):
    name: Name
    code: Name
    category: ToolCategory
    specifications: Text = ""


class ToolConfirmations(Model):
    collectedToolIds: list[Identifier] = Field(default_factory=list, max_length=30)


class ManufacturingTools:
    def __init__(self, repository):
        self.repo = repository

    def snapshots(self, identifiers, transaction=None):
        result = []
        for key in identifiers:
            row = self.repo.read("tools", key, transaction)
            result.append({"id": key, **Tool.model_validate({
                field: row[field] for field in Tool.model_fields
            }).model_dump()})
        return result

    def list(self, search="", category=None, location=None, offset=0, limit=50):
        for _ in range(3):
            before = self.repo.workspace.get().to_dict()
            rows = [snapshot.to_dict() for snapshot in self.repo.collection("tools").stream()]
            counts = {"total": len(rows), "withVendor": sum(bool(row.get("checkout")) for row in rows)}
            counts["available"] = counts["total"] - counts["withVendor"]
            counts.update({kind: sum(row["category"] == kind for row in rows)
                           for kind in ("gauge", "fixture", "die", "other")})
            term = search.strip().casefold()
            matches = sorted([
                row for row in rows
                if (not category or row["category"] == category)
                and (not location or bool(row.get("checkout")) == (location == "vendor"))
                and (not term or any(term in str(value).casefold() for value in (
                    row["code"], row["name"], row["specifications"],
                    *((row.get("checkout") or {}).get(key, "") for key in (
                        "supplierName", "productName", "operationName", "recordNumber",
                    )),
                )))
            ], key=lambda row: (row["code"].casefold(), row["id"]))
            if before == self.repo.workspace.get().to_dict():
                return {"items": matches[offset:offset + limit], "total": len(matches),
                        "counts": counts, **self.repo.meta()}
        raise Problem("Tool inventory changed while loading. Refresh it.", 409, "read_changed")

    def plan(self, transaction, action, body, actor):
        fields = Tool.model_validate(body.data).model_dump()
        old = self.repo.ref("tools", body.id).get(transaction=transaction).to_dict()
        if action == "create" and old:
            raise Problem("This tool already exists.", 409, "record_exists")
        if action == "edit" and not old:
            raise Problem("Tool not found.", 404, "not_found")
        self.repo.check(old, body.baseVersion)
        if old and old.get("checkout"):
            raise Problem("Collect this tool before editing its inventory details.", 409, "tool_in_use")
        if old and (old["code"] != fields["code"] or old["category"] != fields["category"]):
            raise Problem("A tool's ID and category stay fixed to protect its tracking history.")
        if any(row["id"] != body.id and row["code"].casefold() == fields["code"].casefold()
               for snapshot in self.repo.collection("tools").stream(transaction=transaction)
               for row in [snapshot.to_dict()]):
            raise Problem("A tool with this ID already exists in inventory.", 409, "duplicate_tool")
        value = self.repo.changed(old, {**fields, "checkout": None}, actor, body.id)
        return [(self.repo.ref("tools", body.id), value)], []

    def custody(self, transaction, action, old, record, data, actor):
        if action not in ("assign", "complete", "reassign", "cancel", "undo"):
            return []
        step = record["operations"][record["currentIndex"] if action == "undo" else old["currentIndex"]]
        tools = step.get("tooling", [])
        identifiers = {tool["id"] for tool in tools}
        returned = set(step.get("returnedToolIds", []))
        outstanding = identifiers - returned if step["assignment"] else set()
        field = "transferredToolIds" if action == "reassign" else "collectedToolIds"
        issuing = action in ("assign", "undo")
        if not issuing:
            confirmed = getattr(data, field)
            required = outstanding
            if len(confirmed) != len(set(confirmed)) or set(confirmed) != required:
                verb = "handover to the new supplier" if action == "reassign" else "pickup from the shop"
                raise Problem(f"Confirm {verb} for every required tool before continuing.",
                              422, "tool_confirmation_required")
        writes = []
        for snapshot in tools:
            key = snapshot["id"]
            if not issuing and key not in outstanding:
                continue
            tool = self.repo.read("tools", key, transaction)
            checkout = tool.get("checkout")
            if issuing:
                if checkout:
                    next_action = "reopening" if action == "undo" else "starting"
                    raise Problem(
                        f"{tool['code']} is already with {checkout['supplierName']} for "
                        f"{checkout['recordNumber']}. Collect it before {next_action} this operation.",
                        409, "tool_unavailable",
                    )
            elif not checkout or (checkout["recordId"], checkout["stepId"]) != (record["id"], step["id"]):
                raise Problem("This tool's location changed. Refresh before continuing.",
                              409, "tool_custody_changed")
            if action in ("assign", "reassign", "undo"):
                owner = step["assignment"]
                checkout = {
                    "recordId": record["id"], "recordNumber": record["number"], "stepId": step["id"],
                    "productId": record["productId"], "productName": record["productName"],
                    "operationName": step["name"], "supplierId": owner["supplierId"],
                    "supplierName": owner["supplierName"], "assignedOn": step["assignedOn"],
                }
            else:
                checkout = None
            writes.append((self.repo.ref("tools", key), self.repo.changed(
                tool, {"checkout": checkout}, actor, key,
            )))
        if tools and step["assignment"] and action in ("complete", "cancel"):
            step["returnedToolIds"] = sorted(identifiers)
        elif tools and action == "undo":
            step["returnedToolIds"] = []
        return writes


def checked_tooling(data):
    codes, expected = set(), {}
    for key, tool in data["tools"].items():
        Tool.model_validate({field: tool[field] for field in Tool.model_fields})
        code = tool["code"].casefold()
        if code in codes:
            raise ValueError("Duplicate physical tool ID.")
        codes.add(code)
        if "checkout" not in tool:
            raise ValueError("Missing tool location.")
    for step in data["steps"].values():
        if set(step.get("toolIds", [])) - data["tools"].keys():
            raise ValueError("An operation references an unknown tool.")
    for record in data["manufacturingRecords"].values():
        for step in record["operations"]:
            tooling = step.get("tooling", [])
            if not isinstance(tooling, list) or len(tooling) > 30:
                raise ValueError("Invalid copied tooling.")
            identifiers = set()
            for snapshot in tooling:
                key = snapshot["id"]
                Tool.model_validate({field: snapshot[field] for field in Tool.model_fields})
                tool = data["tools"][key]
                if key in identifiers or any(
                    snapshot[field] != tool[field] for field in ("code", "category")
                ):
                    raise ValueError("Invalid physical tool reference.")
                identifiers.add(key)
            returned = step.get("returnedToolIds", [])
            if (not isinstance(returned, list) or len(returned) != len(set(returned))
                    or set(returned) - identifiers):
                raise ValueError("Invalid tool returns.")
            if step["status"] in ("ready", "pending") and returned:
                raise ValueError("Unassigned tooling cannot be returned.")
            if step["status"] in ("completed", "cancelled") and step["assignment"]:
                if set(returned) != identifiers:
                    raise ValueError("Finished work has uncollected tools.")
            if step["status"] != "in_progress":
                continue
            owner = step["assignment"]
            for key in identifiers - set(returned):
                if key in expected:
                    raise ValueError("The same physical tool is issued to two operations.")
                expected[key] = {
                    "recordId": record["id"], "recordNumber": record["number"], "stepId": step["id"],
                    "productId": record["productId"], "productName": record["productName"],
                    "operationName": step["name"], "supplierId": owner["supplierId"],
                    "supplierName": owner["supplierName"], "assignedOn": step["assignedOn"],
                }
    if any(tool["checkout"] != expected.get(key) for key, tool in data["tools"].items()):
        raise ValueError("Tool locations do not match manufacturing work.")
    for event in data["manufacturingRecordEvents"].values():
        if "tooling" not in event:
            continue
        record = data["manufacturingRecords"][event["recordId"]]
        steps = {step["id"]: step for step in record["operations"]}
        step = steps.get(event.get("stepId"))
        if not step or event["tooling"] != step.get("tooling"):
            raise ValueError("Tool history does not match the copied operation.")
        identifiers = {tool["id"] for tool in event["tooling"]}
        for field in ("collectedToolIds", "transferredToolIds"):
            if field in event:
                confirmed = event[field]
                if (not isinstance(confirmed, list) or len(confirmed) != len(set(confirmed))
                        or set(confirmed) - identifiers):
                    raise ValueError("Invalid tooling confirmations in history.")


def manufacturing_tools_router(repository):
    router = APIRouter(prefix="/tools")

    @router.get("")
    def listing(
        search: str = Query("", max_length=200), category: ToolCategory | None = None,
        location: Literal["available", "vendor"] | None = None,
        offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200),
    ):
        return ManufacturingTools(repository()).list(search, category, location, offset, limit)

    def mutate(request, action, body):
        return repository().mutate(
            f"tool:{action}", body.id, body, request.state.actor,
            request.headers.get("x-producttrackr-workspace"),
            request.headers.get("x-producttrackr-generation"),
        )

    @router.post("")
    def create(body: Command, request: Request):
        if body.baseVersion is not None:
            raise Problem("A new tool cannot have a base version.")
        return mutate(request, "create", body)

    @router.put("/{tool_id}")
    def edit(tool_id: Identifier, body: Command, request: Request):
        if body.id != tool_id:
            raise Problem("The tool identifier does not match.")
        return mutate(request, "edit", body)

    return router
