from fastapi import APIRouter, Request
from google.api_core.exceptions import AlreadyExists, FailedPrecondition
from pydantic import Field, field_validator, model_validator

from .domain import Model, Problem
from .firestore_storage import FirestoreRepository
from .storage import LocalBackend

OWNER = "info@jsd-komor.com"
SALES, SERVICE, PRODUCT = "sales.access", "service.access", "product.access"
UPDATES = {SALES: "sales.update", SERVICE: "service.update", PRODUCT: "product.update"}
ALL = set(UPDATES)
PERMISSIONS = ALL.union(UPDATES.values())
SERVICE_KINDS = {"engineer", "service_record", "service_attachment", "service_plan"}
SALES_KINDS = {"account", "contact", "record", "model", "sent_part"}


class Role(Model):
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    name: str = Field(min_length=1, max_length=64)
    permissions: list[str] = Field(min_length=1)

    @field_validator("permissions")
    @classmethod
    def one_level_per_trackr(cls, keys):
        if not PERMISSIONS.issuperset(keys):
            raise ValueError("Unknown Trackr permission.")
        if len({key.partition(".")[0] for key in keys}) != len(keys):
            raise ValueError("Choose one level of access per Trackr.")
        return keys


class User(Model):
    email: str = Field(max_length=254, pattern=r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
    roles: list[str] = Field(min_length=1)

    @field_validator("email")
    @classmethod
    def normalize(cls, value):
        return value.casefold()


class Policy(Model):
    version: int = Field(default=0, ge=0)
    roles: list[Role] = []
    users: list[User] = []

    @model_validator(mode="after")
    def validate_policy(self):
        ids, names, emails = {"admin", "owner"}, {"admin", "owner"}, {OWNER}
        for role in self.roles:
            if role.id.casefold() in ids or role.name.casefold() in names:
                raise ValueError("Role names and IDs must be unique. Owner and Admin are reserved.")
            ids.add(role.id.casefold())
            names.add(role.name.casefold())
        available = {role.id for role in self.roles} | {"admin"}
        for user in self.users:
            if user.email in emails:
                raise ValueError("Each email can appear only once. The owner is protected.")
            if not set(user.roles) <= available:
                raise ValueError("Reassign users before removing a role.")
            emails.add(user.email)
        return self

    def grants(self, email):
        assigned = next((user.roles for user in self.users if user.email == email), [])
        admin = email == OWNER or "admin" in assigned
        permissions = ALL if admin else {
            key for role in self.roles if role.id in assigned for key in role.permissions
        }
        permissions = permissions - {UPDATES[key] for key in ALL if key in permissions}
        return {"isAdmin": admin, "isOwner": email == OWNER, "permissions": sorted(permissions)}


def denied():
    raise Problem("This account does not have access. Contact your administrator.", 403, "access_denied")


def check_change(current, updated, actor):
    if updated.version != current.version:
        raise Problem("Access changed. Reload before saving.", 409, "stale_access")
    if actor != OWNER:
        def admins(policy):
            return {user.email: user.roles for user in policy.users if "admin" in user.roles}

        if not current.grants(actor)["isAdmin"] or admins(current) != admins(updated):
            denied()
    updated.version += 1


class AccessStore:
    def __init__(self, settings, repo):
        self.local = settings.mode == "demo"
        if self.local:
            self.path = settings.data_dir / "access" / "policy.json"
        elif isinstance(repo, FirestoreRepository):
            self.client = repo.client
            self.ref = repo.workspace.collection("access").document("policy")
        else:
            self.ref = None

    def read(self):
        if self.local:
            return Policy.model_validate_json(self.path.read_bytes()) if self.path.exists() else Policy()
        if self.ref is None:
            return Policy()
        return Policy.model_validate(self.ref.get().to_dict() or {})

    def save(self, updated, actor):
        if self.local:
            with LocalBackend(self.path.parent)._lock():
                check_change(self.read(), updated, actor)
                temp = self.path.with_suffix(".tmp")
                temp.write_text(updated.model_dump_json(), encoding="utf-8")
                temp.replace(self.path)
            return
        if self.ref is None:
            raise Problem("Access management requires Firestore in production.", 409, "migration_required")
        snapshot = self.ref.get()
        check_change(Policy.model_validate(snapshot.to_dict() or {}), updated, actor)
        try:
            if snapshot.exists:
                option = self.client.write_option(last_update_time=snapshot.update_time)
                self.ref.update(updated.model_dump(), option=option)
            else:
                self.ref.create(updated.model_dump())
        except (AlreadyExists, FailedPrecondition):
            raise Problem("Access changed. Reload before saving.", 409, "stale_access") from None


def entity_permission(kind):
    if kind in SERVICE_KINDS:
        return SERVICE
    if kind in SALES_KINDS:
        return SALES
    denied()


def can_prepare(body, grants):
    keys = grants["permissions"]
    full = entity_permission(body.entityType)
    return full in keys or (
        body.entityId is not None and body.entityType in {"record", "service_record", "service_plan"}
        and UPDATES[full] in keys
    )


def customer_lookup(row, grants):
    if SALES in grants["permissions"] or UPDATES[SALES] in grants["permissions"]:
        return row
    data = row["data"]
    return {"entityId": row["entityId"], "data": {"name": data["name"], "machines": data.get("machines", [])}}


def allowed(request, grants):
    # Nested FastAPI routers can expose only a relative template on route.path.
    path = request.scope["path"]
    keys = set(grants["permissions"])
    if path == "/api/me":
        return True
    if path in {"/api/backups/restore", "/api/backups/inspect"}:
        return grants["isOwner"]
    if grants["isAdmin"]:
        return True
    if not keys:
        return False
    if path in {"/api/status", "/api/writes/prepare"}:
        return True
    if request.method == "GET":
        keys.update(full for full, limited in UPDATES.items() if limited in keys)
        if path == "/api/accounts" and SERVICE in keys:
            return True
        if path in {"/api/models", "/api/parts/catalog", "/api/parts/catalog/pdf"} and PRODUCT in keys:
            return True
        if SALES in keys and (
            path in {"/api/manufacturing/inventory/order-shortages",
                     "/api/manufacturing/inventory/order-shortages/pdf"}
            or request.scope["route"].path.endswith("/inventory/products/{product_id}/demand")
        ):
            return True
    elif request.method in {"PATCH", "POST"}:
        route = request.scope["route"].path
        if UPDATES[SALES] in keys and route in {
            "/api/records/{entity_id}", "/api/records/{entity_id}/product-notes",
            "/api/records/{entity_id}/parts", "/api/records/{entity_id}/stage",
            "/api/records/{entity_id}/payment", "/api/records/{entity_id}/followups",
            "/api/records/{entity_id}/feedback", "/api/records/{entity_id}/discard",
        }:
            return True
        if UPDATES[SERVICE] in keys and route in {
            "/api/service-records/{entity_id}", "/api/service-records/{entity_id}/stage",
            "/api/service-records/{entity_id}/discard", "/api/next-service/{entity_id}",
            "/api/next-service/{entity_id}/status",
        }:
            return True
        if UPDATES[PRODUCT] in keys and path.startswith("/api/manufacturing/records/") and (
            route.endswith("/records/{record_id}/{action}")
        ):
            return True
    area = path.split("/")[2]
    if area == "entities":
        return entity_permission(request.path_params["kind"]) in keys
    if area in {"engineers", "service-records", "next-service"}:
        return SERVICE in keys
    if area in {"accounts", "contacts", "records", "models", "parts", "dashboard"}:
        return SALES in keys
    if area == "manufacturing":
        return PRODUCT in keys and path.removeprefix("/api/manufacturing/").partition("/")[0] in {
            "products", "operations", "suppliers", "contacts", "steps", "meta",
            "inventory", "records", "tools",
        }
    return False


def access_router(store):
    router = APIRouter()

    @router.get("/api/settings/access")
    def access_settings(request: Request):
        return {
            **request.state.policy.model_dump(), "owner": OWNER, "isOwner": request.state.grants["isOwner"],
        }

    @router.put("/api/settings/access")
    def update_access(body: Policy, request: Request):
        store.save(body, request.state.actor)
        return {**body.model_dump(), "owner": OWNER, "isOwner": request.state.grants["isOwner"]}

    return router
