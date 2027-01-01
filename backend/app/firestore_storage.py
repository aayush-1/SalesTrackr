"""Transactional live storage. Immutable payloads are separate from indexed projections."""

import hashlib
import json
import os
import threading
import time
import zlib
from itertools import product
from urllib.parse import urlsplit
from uuid import uuid4

from google.api_core.exceptions import AlreadyExists
from google.auth.credentials import AnonymousCredentials
from google.cloud import firestore
from google.cloud.firestore_v1.base_query import FieldFilter

from .domain import MODELS, Problem, RecordData, Revision, now, record_stage
from .queries import (
    VIEWS,
    account_city_options,
    account_filters_match,
    account_matches,
    account_name_key,
    matches,
    query_records,
)
from .storage import digest, encode, history_heads
from .timing import timed_phase

CHUNK_SIZE = 512 * 1024
MAX_PAYLOAD = 256 * 1024 * 1024
VIEW_VERSION = 6


def filtered(query, field, operator, value):
    return query.where(filter=FieldFilter(field, operator, value))


def bucket(view="all", account_id=None, stage=None):
    return f"record|{view}|{account_id or '*'}|{stage or '*'}"


def view_index(control):
    return {
        "dataset": control["activeDataset"], "version": VIEW_VERSION, "sequence": control["sequence"],
    }


def projection(revisions, heads=None):
    from .service_records import manual_plan_projection, service_projection

    first = revisions[0]
    heads = history_heads(revisions) if heads is None else heads
    current = [r for r in revisions if r["id"] in heads]
    row = {
        "entityId": first["entityId"],
        "kind": first["entityType"],
        "heads": sorted(heads),
        "conflicted": len(heads) != 1,
        "viewVersion": VIEW_VERSION,
    }
    if row["kind"] in ("account", "model"):
        names = {r["id"]: r["data"]["name"] for r in current}
        row.update(
            headNames=names,
            nameChars=sorted(set("".join(account_name_key(name) for name in names.values()))),
        )
        if len(current) == 1:
            data = current[0]["data"]
            row.update(
                name=data["name"], address=data.get("address", ""),
                nameSort=data["name"].casefold(), nameSearchChars=sorted(set(data["name"].casefold())),
            )
            if row["kind"] == "account":
                row.update(
                    city=data.get("city", ""), state=data.get("state", ""), country=data.get("country", ""),
                )
    if len(current) == 1 and row["kind"] == "sent_part":
        data = current[0]["data"]
        row.update(
            accountId=data["accountId"], machineId=data.get("machineId") or "",
            productId=data["productId"], sourceRecordId=data.get("sourceRecordId") or "",
            sentOn=data["sentOn"], active=data["active"], source=data["source"],
        )
    if len(current) == 1 and row["kind"] == "engineer":
        data = current[0]["data"]
        row.update(nameSort=data["name"].casefold(), directoryData=data)
    if len(current) == 1 and row["kind"] == "service_record":
        row.update(
            **service_projection(current[0]),
            serviceCreatedAt=min(raw["createdAt"] for raw in revisions),
        )
    if len(current) == 1 and row["kind"] == "service_plan":
        row.update(manual_plan_projection(current[0]))
    if len(current) == 1 and row["kind"] == "service_attachment":
        row.update(serviceRecordId=current[0]["data"]["serviceRecordId"],
                   active=current[0]["data"]["active"], uploadedAt=current[0]["data"]["uploadedAt"])
    if len(current) == 1 and row["kind"] in ("record", "contact"):
        data = current[0]["data"]
        row.update(accountId=data["accountId"], contactId=data.get("contactId"))
        if row["kind"] == "record":
            data = RecordData.model_validate(data).model_dump(mode="json")
            stage = record_stage(data)
            views = [view for view in VIEWS if matches(data, view)]
            row.update(
                acquiredOn=data["stageDates"]["new_lead"],
                views=views,
                buckets=[
                    bucket(view, account_id, stage_filter)
                    for view, account_id, stage_filter in product(
                        views, (None, data["accountId"]), (None, stage)
                    )
                ],
                queryData={key: data[key] for key in (
                    "accountId", "productNotes", "stageDates", "workflowVersion", "discarded",
                    "paymentReceived", "feedbackReceived", "nextFollowUpOn",
                )},
            )
    return row


def counters(rows):
    counts = {kind: 0 for kind in MODELS}
    dashboard = {view: 0 for view in VIEWS}
    conflicts = 0
    for row in rows:
        counts[row["kind"]] += 1
        conflicts += row["conflicted"]
        for view in row.get("views", []):
            dashboard[view] += 1
    return {"entityCounts": counts, "dashboard": dashboard, "conflictCount": conflicts}


class FirestoreRepository:
    def __init__(self, settings, client=None, *, initialize=False):
        self.settings = settings
        if os.getenv("K_SERVICE") and settings.mode != "production":
            raise RuntimeError("Demo mode is forbidden on Cloud Run.")
        if settings.mode == "demo" and (
            not os.getenv("FIRESTORE_EMULATOR_HOST")
            or not settings.firestore_project.startswith("demo-")
            or urlsplit(f"http://{os.getenv('FIRESTORE_EMULATOR_HOST', '')}").hostname
            not in ("localhost", "127.0.0.1", "::1")
        ):
            raise RuntimeError("The local Firestore backend requires an isolated emulator.")
        if settings.mode == "production" and os.getenv("FIRESTORE_EMULATOR_HOST"):
            raise RuntimeError("Production cannot use the Firestore emulator.")
        self.client = client or firestore.Client(
            project=settings.firestore_project,
            database=settings.firestore_database,
            credentials=AnonymousCredentials() if settings.mode == "demo" else None,
        )
        self.workspace = self.client.collection("workspaces").document(settings.firestore_workspace)
        self.lock = threading.RLock()
        self.backend = self
        self.synced_at = None
        self.error = None
        self.control = {}
        if initialize or settings.mode == "demo":
            namespace = uuid4().hex
            try:
                self.workspace.create({
                    "activeDataset": namespace, "generation": namespace, "sequence": 0,
                    "maintenance": None, "weeklyEnabled": True, "servicePlanIndex": 3, **counters([]),
                    "viewIndex": {"dataset": namespace, "version": VIEW_VERSION, "sequence": 0},
                })
            except AlreadyExists:
                pass
        self.sync()

    @property
    def namespace(self):
        return self.workspace.collection("datasets").document(self.control["activeDataset"])

    @property
    def generation(self):
        return self.control["generation"]

    @property
    def meta(self):
        # The existing synthetic demo seeder only needs an emptiness check.
        first = next(self.namespace.collection("revisions").limit(1).stream(), None)
        return {"initialized": True} if first else {}

    def allocate(self):
        return uuid4().hex

    def _apply(self, revision):
        pass

    def sync(self, force=False):
        with self.lock:
            self._sync()

    def _sync(self):
        value = self.workspace.get().to_dict()
        if not value or not value.get("activeDataset"):
            raise Problem("Firestore has not been migrated and activated.", 503, "storage_uninitialized")
        maintenance = value.get("maintenance")
        if maintenance and maintenance.get("expires", float("inf")) <= time.time():
            @firestore.transactional
            def expire(transaction):
                control = self.workspace.get(transaction=transaction).to_dict()
                pending = control.get("maintenance")
                if pending and pending.get("expires", float("inf")) <= time.time():
                    control = {
                        **control, "maintenance": None,
                        ("lastCleanupError" if pending.get("kind") == "cleanup" else "lastBackupError"): (
                            "An interrupted cleanup expired. Resume it from Settings."
                            if pending.get("kind") == "cleanup"
                            else "An interrupted restore expired; the existing live data was retained."
                        ),
                    }
                    transaction.set(self.workspace, control)
                return control

            value = expire(self.client.transaction())
        self.control = value
        if not value.get("maintenance") and value.get("viewIndex") != view_index(value):
            self._upgrade_views()
            value = self.workspace.get().to_dict()
            self.control = value
        self.synced_at = now()
        self.error = "Storage maintenance is in progress." if value.get("maintenance") else None

    def _upgrade_views(self):
        self._upgrade_service_plans()
        # Original revision payloads and dates stay immutable.
        namespace, generation = self.namespace, self.generation

        def guard(control):
            self.check_generation(generation, control)
            if control["activeDataset"] != namespace.id:
                raise Problem("The workspace changed. Refresh and retry.", 409, "workspace_changed")

        @firestore.transactional
        def rebuild(transaction, ref):
            control = self.workspace.get(transaction=transaction).to_dict()
            guard(control)
            old = ref.get(transaction=transaction).to_dict()
            if not old or old.get("viewVersion") == VIEW_VERSION:
                return
            revisions = [self._revision(key, namespace) for key in old["heads"]]
            if any(row["entityId"] != ref.id or row["entityType"] != "record" for row in revisions):
                raise Problem("A current-version index was altered.", 503, "data_altered")
            row = projection(revisions, heads=set(old["heads"]))
            dashboard = {
                view: control["dashboard"].get(view, 0)
                + int(view in row.get("views", [])) - int(view in old.get("views", []))
                for view in VIEWS
            }
            transaction.set(ref, row)
            transaction.update(self.workspace, {"dashboard": dashboard})

        @firestore.transactional
        def finish(transaction, sequence, dashboard):
            control = self.workspace.get(transaction=transaction).to_dict()
            guard(control)
            if control["sequence"] != sequence:
                return False
            transaction.update(self.workspace, {
                "viewIndex": view_index(control), "dashboard": dashboard,
            })
            return True

        query = filtered(namespace.collection("entities"), "kind", "==", "record")
        for _ in range(3):
            control = self.workspace.get().to_dict()
            guard(control)
            for item in query.stream():
                if item.to_dict().get("viewVersion") != VIEW_VERSION:
                    rebuild(self.client.transaction(), item.reference)
            dashboard = counters([item.to_dict() for item in query.stream()])["dashboard"]
            if finish(self.client.transaction(), control["sequence"], dashboard):
                return
        raise Problem(
            "Records changed while rebuilding indexes. Retry shortly.", 503, "index_upgrade_pending",
        )

    def _upgrade_service_plans(self):
        from .service_plans import consolidate_plans, plan_entry

        if self.control.get("servicePlanIndex") == 3:
            return
        revisions, before = self.snapshot()
        namespace, generation = self.namespace, self.generation
        known = {raw["id"] for raw in revisions}
        additions = [raw for raw in consolidate_plans(revisions) if raw["id"] not in known]
        payloads = {raw["id"]: self._store_payload(raw) for raw in additions}

        def guard(control, sequence):
            self.check_generation(generation, control)
            if control["sequence"] != sequence or control["activeDataset"] != namespace.id:
                raise Problem("Services changed during the planning upgrade. Retry shortly.",
                              503, "index_upgrade_pending")

        @firestore.transactional
        def add(transaction, batch, sequence):
            control = self.workspace.get(transaction=transaction).to_dict()
            guard(control, sequence)
            prepared = []
            for raw in batch:
                entity = namespace.collection("entities").document(raw["entityId"])
                old = entity.get(transaction=transaction).to_dict()
                version = namespace.collection("revisions").document(raw["id"])
                if version.get(transaction=transaction).exists:
                    raise Problem("Planning upgrade changed. Retry shortly.", 503, "index_upgrade_pending")
                if (old or {}).get("heads", []) != raw["parents"]:
                    raise Problem("Planning history changed. Retry shortly.", 503, "index_upgrade_pending")
                prepared.append((raw, entity, version, old))
            counts = dict(control["entityCounts"])
            for raw, entity, version, old in prepared:
                metadata = {key: raw[key] for key in (
                    "id", "entityId", "entityType", "parents", "createdAt", "actor", "fingerprint",
                )}
                transaction.create(version, {**metadata, "hash": payloads[raw["id"]]["hash"]})
                transaction.set(entity, projection([raw], heads={raw["id"]}))
                counts["service_plan"] = counts.get("service_plan", 0) + (old is None)
            control = {**control, "entityCounts": counts, "sequence": sequence + 1}
            transaction.set(self.workspace, control)
            return control

        for start in range(0, len(additions), 25):
            before = add(self.client.transaction(), additions[start:start + 25], before["sequence"])
        plans = {raw["entityId"]: plan_entry(raw) for raw in self.list("service_plan")}
        existing = {item.id for item in namespace.collection("nextServicePlans").stream()}
        changes = [(key, plans.get(key)) for key in sorted(existing | plans.keys())]

        @firestore.transactional
        def index(transaction, batch, final=False):
            control = self.workspace.get(transaction=transaction).to_dict()
            guard(control, before["sequence"])
            for key, value in batch:
                ref = namespace.collection("nextServicePlans").document(key)
                if value is None:
                    transaction.delete(ref)
                else:
                    transaction.set(ref, value)
            if final:
                transaction.update(self.workspace, {"servicePlanIndex": 3})

        for start in range(0, len(changes), 100):
            index(self.client.transaction(), changes[start:start + 100])
        index(self.client.transaction(), [], final=True)
        self.control = self.workspace.get().to_dict()

    def metadata(self):
        return {
            "syncedAt": self.synced_at,
            "conflictCount": self.control["conflictCount"],
            "complete": not self.control["conflictCount"] and not self.error,
            "generation": self.generation,
            "storageBackend": "firestore",
        }

    def check_generation(self, generation, control=None):
        control = control or self.control
        if not generation or generation != control["generation"]:
            raise Problem(
                "The workspace was restored or this page is outdated. Refresh before saving.",
                409, "workspace_changed",
            )
        if control.get("maintenance"):
            raise Problem("Storage maintenance is in progress. Please retry shortly.", 503, "maintenance")

    def _store_payload(self, raw):
        data = encode(raw)
        if len(data) > MAX_PAYLOAD:
            raise Problem("This saved version exceeds the supported payload size.", 413, "record_size")
        key = hashlib.sha256(data).hexdigest()
        ref = self.workspace.collection("payloads").document(key)
        existing = ref.get().to_dict()
        if existing:
            if existing["hash"] != key or existing["size"] != len(data):
                raise Problem("Immutable payload metadata was altered.", 503, "data_altered")
            return existing
        packed = zlib.compress(data)
        parts = [packed[i:i + CHUNK_SIZE] for i in range(0, len(packed), CHUNK_SIZE)]
        value = {
            "hash": key, "size": len(data), "packedSize": len(packed), "parts": len(parts),
            "encoding": hashlib.sha256(packed).hexdigest(),
        }
        collection = self._part_collection(ref, value)
        for start in range(0, len(parts), 12):
            batch = self.client.batch()
            for index in range(start, min(start + 12, len(parts))):
                part = collection.document(str(index))
                batch.set(part, {"data": parts[index]})
            batch.commit()
        try:
            ref.create(value)
        except AlreadyExists:
            existing = ref.get().to_dict()
            if existing["hash"] != key or existing["size"] != len(data):
                raise Problem("Immutable payload metadata was altered.", 503, "data_altered") from None
            return existing
        return value

    @staticmethod
    def _part_collection(ref, info):
        # Separate compressed encodings cannot overwrite each other across zlib versions.
        if info.get("encoding"):
            return ref.collection("encodings").document(info["encoding"]).collection("parts")
        return ref.collection("parts")

    def _payload(self, metadata):
        try:
            return self._checked_payload(metadata)
        except (KeyError, TypeError, ValueError, zlib.error, json.JSONDecodeError):
            raise Problem("A saved payload or its index is invalid.", 503, "data_altered") from None

    @staticmethod
    def _validate_info(metadata, info):
        if (
            not isinstance(metadata.get("hash"), str) or len(metadata["hash"]) != 64
            or any(character not in "0123456789abcdef" for character in metadata["hash"])
        ):
            raise Problem("A saved payload index is invalid.", 503, "data_altered")
        if not info or info["hash"] != metadata["hash"]:
            raise Problem("A saved payload is missing.", 503, "data_removed")
        if (
            not 0 < info["size"] <= MAX_PAYLOAD
            or not 0 < info["packedSize"] <= MAX_PAYLOAD + 1024 * 1024
            or info["parts"] != (info["packedSize"] + CHUNK_SIZE - 1) // CHUNK_SIZE
        ):
            raise Problem("A saved payload size is invalid.", 503, "data_altered")

    def _checked_payload(self, metadata, info=None, parts=None):
        ref = self.workspace.collection("payloads").document(metadata["hash"])
        info = info if info is not None else ref.get().to_dict()
        self._validate_info(metadata, info)
        if parts is None:
            collection = self._part_collection(ref, info)
            refs = [collection.document(str(index)) for index in range(info["parts"])]
            parts = {int(item.id): item.to_dict() for item in self.client.get_all(refs)}
        if (
            len(parts) != info["parts"]
            or any(
                not part or not isinstance(part.get("data"), bytes) or not 0 < len(part["data"]) <= CHUNK_SIZE
                for part in parts.values()
            )
        ):
            raise Problem("A saved payload is incomplete.", 503, "data_removed")
        packed = b"".join(parts[index]["data"] for index in range(info["parts"]))
        decompressor = zlib.decompressobj()
        data = decompressor.decompress(packed, MAX_PAYLOAD + 1)
        if (
            len(data) > MAX_PAYLOAD or not decompressor.eof or decompressor.unused_data
            or len(data) != info["size"] or len(packed) != info["packedSize"]
            or hashlib.sha256(data).hexdigest() != metadata["hash"]
        ):
            raise Problem("A saved payload failed its integrity check.", 503, "data_altered")
        raw = json.loads(data)
        if any(
            raw[key] != metadata[key]
            for key in ("id", "entityId", "entityType", "parents", "createdAt", "fingerprint", "actor")
            if key in metadata
        ):
            raise Problem("A saved version index was altered.", 503, "data_altered")
        return raw

    def _payload_infos(self, hashes):
        keys = sorted(set(hashes))
        values = {}
        for start in range(0, len(keys), 100):
            refs = [
                self.workspace.collection("payloads").document(key) for key in keys[start:start + 100]
            ]
            values.update((item.id, item.to_dict()) for item in self.client.get_all(refs))
        return values

    def _payloads(self, entries):
        infos = self._payload_infos(entry["hash"] for entry in entries)
        for entry in entries:
            self._validate_info(entry, infos.get(entry["hash"]))
        if sum(infos[entry["hash"]]["size"] for entry in entries) > MAX_PAYLOAD:
            raise Problem("The snapshot exceeds the 256 MiB expanded-data limit.", 413, "backup_size")
        result, group, size = [], [], 0

        def read_group():
            refs, locations = [], {}
            for entry in group:
                key = entry["hash"]
                ref = self.workspace.collection("payloads").document(key)
                collection = self._part_collection(ref, infos[key])
                for index in range(infos[key]["parts"]):
                    part = collection.document(str(index))
                    refs.append(part)
                    locations[part.path] = (key, index)
            parts = {}
            for item in self.client.get_all(refs):
                key, index = locations[item.reference.path]
                parts.setdefault(key, {})[index] = item.to_dict()
            return [
                self._checked_payload(entry, infos[entry["hash"]], parts.get(entry["hash"], {}))
                for entry in group
            ]

        for entry in entries:
            packed_size = infos[entry["hash"]]["packedSize"]
            if group and (len(group) >= 100 or size + packed_size > 4 * 1024 * 1024):
                result.extend(read_group())
                group, size = [], 0
            group.append(entry)
            size += packed_size
        if group:
            result.extend(read_group())
        return result

    def _revision(self, revision_id, namespace=None):
        metadata = (namespace or self.namespace).collection("revisions").document(revision_id).get().to_dict()
        if not metadata:
            raise Problem("A saved version is missing.", 503, "data_removed")
        raw = self._payload(metadata)
        if any(raw[key] != metadata[key] for key in ("id", "entityId", "entityType", "parents", "createdAt")):
            raise Problem("A saved version index was altered.", 503, "data_altered")
        return raw

    def _entity(self, entity_id, kind=None):
        row = self.namespace.collection("entities").document(entity_id).get().to_dict()
        if not row or (kind and row["kind"] != kind):
            raise Problem("Record not found.", 404, "not_found")
        return row

    def current(self, entity_id, kind=None):
        row = self._entity(entity_id, kind)
        if row["conflicted"]:
            raise Problem(
                "This record has conflicting saved versions. Resolve it first.", 409, "record_conflict"
            )
        revision = self._revision(row["heads"][0])
        if revision["entityId"] != entity_id or revision["entityType"] != row["kind"]:
            raise Problem("A current-version index was altered.", 503, "data_altered")
        return revision

    def exists(self, entity_id):
        return self.namespace.collection("entities").document(entity_id).get().exists

    def is_current(self, revision):
        row = self.namespace.collection("entities").document(revision["entityId"]).get().to_dict()
        return bool(row and row["heads"] == [revision["id"]])

    def _entities(self, kind=None, include_conflicts=False):
        query = self.namespace.collection("entities")
        if kind:
            query = filtered(query, "kind", "==", kind)
        if not include_conflicts:
            query = filtered(query, "conflicted", "==", False)
        return query

    def list(self, kind):
        return [self._revision(item.to_dict()["heads"][0]) for item in self._entities(kind).stream()]

    def conflicts(self):
        query = filtered(self.namespace.collection("entities"), "conflicted", "==", True)
        return [{
            "entityId": item.id, "entityType": item.to_dict()["kind"],
            "versions": [self._revision(head) for head in item.to_dict()["heads"]],
        } for item in query.stream()]

    def prior_write(self, write_id, fingerprint, actor, entity_id):
        metadata = self.namespace.collection("revisions").document(write_id).get().to_dict()
        if not metadata:
            return None
        self._check_prior(metadata, fingerprint, actor, entity_id)
        return self._payload(metadata)

    @staticmethod
    def _check_prior(metadata, fingerprint, actor, entity_id):
        if (
            metadata["entityId"] != entity_id or metadata["fingerprint"] != fingerprint
            or metadata["actor"] != actor
        ):
            raise Problem("Save identifier was used for a different request.", 409, "write_id_reused")

    def mutate(self, kind, write, action, actor, transform, create, generation):
        with timed_phase("syncBeforeMs"):
            self.sync()
        self.check_generation(generation)
        fingerprint = digest({"kind": kind, "action": action, "write": write.model_dump(mode="json")})
        prior = self.prior_write(write.writeId, fingerprint, actor, write.entityId)
        if prior:
            return {"revision": prior, "warning": None}
        with timed_phase("readCurrentMs"):
            old = None if create else self.current(write.entityId, kind)
        if create and (write.baseRevision is not None or self.exists(write.entityId)):
            raise Problem("That record already exists.", 409, "record_exists")
        if old and write.baseRevision != old["id"]:
            raise Problem("This record changed. Refresh before editing.", 409, "stale_edit")
        if kind == "record" and old and old["data"].get("discarded", False):
            raise Problem("Discarded sales records are read-only.", 409, "discarded_record")
        data = transform(old["data"] if old else None).model_dump(mode="json")
        if old and kind in ("record", "contact") and old["data"]["accountId"] != data["accountId"]:
            raise Problem("Contacts and sales records cannot be reassigned to another account.")
        revision = Revision(
            id=write.writeId, entityId=write.entityId, entityType=kind,
            parents=[old["id"]] if old else [], createdAt=now(), actor=actor,
            action=action, reason=getattr(write.data, "reason", ""), fingerprint=fingerprint, data=data,
        ).model_dump(mode="json")
        return self.commit(
            revision, generation=generation,
            plan_dates=write.data.dates[1:] if action == "create_service_plans" else (),
        )

    def commit(self, revision, *, generation=None, plan_dates=()):
        from .inventory import Inventory, check_budget
        from .manufacturing_storage import ManufacturingRepository
        from .sales_parts import prepare_delivery_write
        from .service_plans import additional_plans, duplicate_plan_dates, plan_entry
        from .service_records import prepare_service_write

        Revision.model_validate(revision)
        MODELS[revision["entityType"]].model_validate(revision["data"])
        generation = generation or self.generation
        namespace = self.namespace
        revision, deliveries, reference_checks = prepare_delivery_write(self, revision)
        revision, service_checks = prepare_service_write(self, revision)
        reference_checks.extend(service_checks)
        deliveries.extend(additional_plans(self, revision, plan_dates))
        inventory = (
            Inventory(ManufacturingRepository(self.settings, client=self.client))
            if revision["entityType"] == "record" and revision["data"].get("inventoryTracked") else None
        )
        with timed_phase("payloadWriteMs"):
            payload = self._store_payload(revision)
            delivery_payloads = {row["id"]: self._store_payload(row) for row in deliveries}
        entity_ref = namespace.collection("entities").document(revision["entityId"])
        version_ref = namespace.collection("revisions").document(revision["id"])
        new_row = projection([revision], heads={revision["id"]})

        @firestore.transactional
        def apply(transaction):
            control = self.workspace.get(transaction=transaction).to_dict()
            self.check_generation(generation, control)
            prior = version_ref.get(transaction=transaction).to_dict()
            if prior:
                self._check_prior(prior, revision["fingerprint"], revision["actor"], revision["entityId"])
                return prior, control, None
            if control.get("viewIndex") != view_index(control):
                raise Problem(
                    "The record index changed during this save. Retry to finish the index update.",
                    503, "index_upgrade_pending",
                )
            old = entity_ref.get(transaction=transaction).to_dict()
            if revision["entityType"] == "record":
                removed = namespace.collection("recordDeletions").document(revision["entityId"]).get(
                    transaction=transaction
                )
                if removed.exists:
                    raise Problem("This sales record was permanently deleted.", 409, "record_deleted")
            if old and old["kind"] != revision["entityType"]:
                raise Problem("That identifier belongs to another entity type.", 409, "record_exists")
            if set(old["heads"] if old else []) != set(revision["parents"]):
                raise Problem("This record changed. Refresh before editing.", 409, "stale_edit")
            data, kind = revision["data"], revision["entityType"]
            if kind == "service_attachment":
                from .service_files import guard_upload

                guard_upload(self, generation, control)
            if kind == "service_record":
                new_row["serviceCreatedAt"] = (old or {}).get("serviceCreatedAt", revision["createdAt"])
            if kind in ("record", "contact"):
                account = namespace.collection("entities").document(data["accountId"]).get(
                    transaction=transaction
                ).to_dict()
                self._reference(account, "account")
                if kind == "record" and data.get("contactId"):
                    contact = namespace.collection("entities").document(data["contactId"]).get(
                        transaction=transaction
                    ).to_dict()
                    self._reference(contact, "contact")
                    if contact["accountId"] != data["accountId"]:
                        raise Problem("Choose a contact belonging to this account.")
                if kind == "record" and data.get("spicChecked"):
                    parent = self._revision(revision["parents"][0])["data"] if revision["parents"] else {}
                    if not parent.get("spicChecked"):
                        candidates = filtered(self._entities("contact", include_conflicts=True),
                                              "accountId", "==", data["accountId"])
                        spic_contacts = []
                        for item in candidates.stream(transaction=transaction):
                            for head in item.to_dict()["heads"]:
                                contact_data = self._revision(head)["data"]
                                if contact_data.get("spicPercentage") is not None:
                                    spic_contacts.append((item.id, contact_data))
                        actual = sorted([
                            (key, row["name"], row["spicPercentage"], row.get("phone", ""))
                            for key, row in spic_contacts
                        ])
                        wanted = sorted([
                            (spic["contactId"], spic["contactName"], spic["percentage"], spic["contactPhone"])
                            for spic in data["spics"]
                        ])
                        if actual != wanted:
                            raise Problem(
                                "The account SPIC contact changed. Refresh and review before saving.",
                                409, "spic_changed",
                            )
            claims = {}
            if kind in ("account", "model"):
                keys = {account_name_key(data["name"])}
                keys.update(account_name_key(name) for name in (old or {}).get("headNames", {}).values())
                for key in keys:
                    name_id = hashlib.sha256(key.encode()).hexdigest()
                    ref = namespace.collection(
                        "accountNames" if kind == "account" else "modelNames",
                    ).document(name_id)
                    claim = ref.get(transaction=transaction).to_dict()
                    claims[key] = (ref, set((claim or {}).get("owners", [])))
                other_owners = claims[account_name_key(data["name"])][1] - {revision["entityId"]}
                if other_owners and (old is None or kind == "model"):
                    raise Problem(
                        "An account with this company name already exists. "
                        "Use the existing account instead of creating a duplicate."
                        if kind == "account" else "A machine model with this name already exists.",
                        409, "account_exists" if kind == "account" else "model_exists",
                    )
            for ref, expected in reference_checks:
                current = ref.get(transaction=transaction).to_dict()
                if not current or any(current.get(key) != value for key, value in expected.items()):
                    raise Problem(
                        "A related account, machine, model or product changed. Refresh and retry.",
                        409, "reference_changed",
                    )
            # The workspace control read/write also serializes competing empty-query results.
            duplicates = duplicate_plan_dates(self, transaction, [revision, *deliveries])
            if duplicates and kind != "service_record":
                days = ", ".join(sorted(set(duplicates.values())))
                raise Problem(
                    f"A plan is already scheduled for this customer and machine on {days}. "
                    "Edit the existing plan or select other dates. No changes were saved.",
                    409, "duplicate_service_plan",
                )
            prepared_deliveries = []
            for row in deliveries:
                if row["entityId"] in duplicates:
                    continue
                ref = namespace.collection("entities").document(row["entityId"])
                previous = ref.get(transaction=transaction).to_dict()
                version = namespace.collection("revisions").document(row["id"])
                existing = version.get(transaction=transaction).to_dict()
                if existing or (previous or {}).get("heads", []) != row["parents"]:
                    raise Problem("Delivery history changed. Retry this save.", 409, "stale_edit")
                if previous and previous["kind"] != row["entityType"]:
                    raise Problem("The delivery identifier is already in use.", 409, "record_exists")
                prepared_deliveries.append((row, ref, version, previous))
            stock_control = inventory.control(transaction) if inventory else None
            stock_writes = inventory.sale(transaction, revision) if inventory else []
            check_budget(stock_writes, extra_writes=3 * len(prepared_deliveries) + 4)
            metadata = {
                key: revision[key]
                for key in ("id", "entityId", "entityType", "parents", "createdAt", "actor", "fingerprint")
            }
            metadata["hash"] = payload["hash"]
            transaction.create(version_ref, metadata)
            transaction.set(entity_ref, new_row)
            if kind == "service_plan":
                transaction.set(namespace.collection("nextServicePlans").document(revision["entityId"]),
                                plan_entry(revision))
            for ref, value in stock_writes:
                transaction.set(ref, value)
            if stock_writes:
                transaction.update(inventory.repo.workspace, {
                    "version": stock_control["version"] + 1,
                    "sequence": stock_control["sequence"] + 1,
                })
            for row, ref, version, previous in prepared_deliveries:
                info = {key: row[key] for key in (
                    "id", "entityId", "entityType", "parents", "createdAt", "actor", "fingerprint",
                )}
                transaction.create(version, {**info, "hash": delivery_payloads[row["id"]]["hash"]})
                transaction.set(ref, projection([row], heads={row["id"]}))
                if row["entityType"] == "service_plan":
                    transaction.set(namespace.collection("nextServicePlans").document(row["entityId"]),
                                    plan_entry(row))
            warning = (
                "Saved. The next service date is already scheduled for this customer and machine; "
                "the existing plan was left unchanged."
            ) if duplicates else None
            for key, (ref, owners) in claims.items():
                owners.discard(revision["entityId"])
                if key == account_name_key(data["name"]):
                    if owners:
                        warning = "Saved. Another account has the same name; check for duplicates."
                    owners.add(revision["entityId"])
                transaction.set(ref, {"owners": sorted(owners)})
            updated = {
                **control,
                "sequence": control["sequence"] + 1,
                "entityCounts": dict(control["entityCounts"]),
                "dashboard": dict(control["dashboard"]),
                "conflictCount": control["conflictCount"] - bool((old or {}).get("conflicted")),
            }
            if old is None:
                updated["entityCounts"][kind] = updated["entityCounts"].get(kind, 0) + 1
            for related_kind in ("sent_part", "service_plan"):
                updated["entityCounts"][related_kind] = updated["entityCounts"].get(related_kind, 0) + sum(
                    previous is None and row["entityType"] == related_kind
                    for row, _, _, previous in prepared_deliveries
                )
            for view in VIEWS:
                updated["dashboard"][view] = updated["dashboard"].get(view, 0) + (
                    int(view in new_row.get("views", [])) - int(view in (old or {}).get("views", []))
                )
            updated["viewIndex"] = view_index(updated)
            transaction.set(self.workspace, updated)
            return None, updated, warning

        with timed_phase("transactionMs"):
            prior, self.control, warning = apply(self.client.transaction())
        self.synced_at = now()
        return {"revision": self._payload(prior) if prior else revision, "warning": warning}

    @staticmethod
    def _reference(row, kind):
        if not row or row["kind"] != kind:
            raise Problem("Record not found.", 404, "not_found")
        if row["conflicted"]:
            raise Problem("Resolve the related record's conflicting versions first.", 409, "record_conflict")

    def create(self, revision):
        return self.commit(revision)["revision"]

    def resolve(self, kind, entity_id, body, actor, generation):
        self.sync()
        self.check_generation(generation)
        fingerprint = digest({
            "kind": kind, "entityId": entity_id, "resolution": body.model_dump(mode="json"),
        })
        prior = self.prior_write(body.writeId, fingerprint, actor, entity_id)
        if prior:
            return {"revision": prior, "warning": None}
        row = self._entity(entity_id, kind)
        if (
            set(row["heads"]) != set(body.parents) or len(row["heads"]) < 2
            or body.selectedRevision not in row["heads"]
        ):
            raise Problem(
                "The conflicting versions changed. Refresh and review them again.", 409, "stale_edit"
            )
        chosen = self._revision(body.selectedRevision)
        revision = Revision(
            id=body.writeId, entityId=entity_id, entityType=kind, parents=sorted(row["heads"]),
            createdAt=now(), actor=actor, action="resolve_conflict", reason=body.reason,
            fingerprint=fingerprint, data=MODELS[kind].model_validate(chosen["data"]).model_dump(mode="json"),
        ).model_dump(mode="json")
        return self.commit(revision, generation=generation)

    def matching_accounts(self, name, exclude=None):
        query = self._entities("account", include_conflicts=True)
        characters = sorted(set(account_name_key(name)))
        if not characters:
            return {"items": [], "total": 0, "exactCount": 0}
        if len(characters) <= 30:
            query = filtered(query, "nameChars", "array_contains_any", characters)
        candidates = []
        for snapshot in query.stream():
            row = snapshot.to_dict()
            candidates.extend({
                "id": revision_id, "entityId": row["entityId"], "entityType": "account",
                "data": {"name": head_name},
            } for revision_id, head_name in row["headNames"].items())
        result = account_matches(candidates, name, exclude)
        for item in result["items"]:
            item["revision"] = self._revision(item["revision"]["id"])
        return result

    def query_accounts(self, search="", offset=0, limit=100, city="", state="", country="", market=""):
        search, city, state, country = search.strip(), city.strip(), state.strip(), country.strip()
        query = self._entities("account")
        if search:
            query = filtered(query, "nameSearchChars", "array_contains", search.casefold()[0])
        if search or city or state or country or market:
            rows = [s.to_dict() for s in query.stream()]
            if country or market:
                for row in rows:
                    if "country" not in row:
                        row["country"] = self._revision(row["heads"][0])["data"].get("country", "")
            rows = sorted(
                (row for row in rows if account_filters_match(row, search, city, state, country, market)),
                key=lambda row: (row["nameSort"], row["entityId"]),
            )
            total, selected = len(rows), rows[offset:offset + limit]
        else:
            query = query.order_by("nameSort").order_by("entityId")
            total = self._count(query)
            selected = [s.to_dict() for s in query.offset(offset).limit(limit).stream()]
        return {"items": [self._revision(row["heads"][0]) for row in selected], "total": total}

    def query_account_cities(self, country="", state=""):
        rows = []
        for snapshot in self._entities("account").stream():
            row = snapshot.to_dict()
            if not row.get("city"):
                continue
            if "country" not in row:
                row["country"] = self._revision(row["heads"][0])["data"].get("country", "")
            rows.append(row)
        return account_city_options(rows, country, state)

    def query_contacts(self, account_id):
        query = filtered(self._entities("contact"), "accountId", "==", account_id)
        return [self._revision(s.to_dict()["heads"][0]) for s in query.stream()]

    @staticmethod
    def _count(query):
        return query.count().get()[0][0].value

    def _account_data(self, ids):
        refs = [self.namespace.collection("entities").document(key) for key in sorted(set(ids))]
        if not refs:
            return {}
        result = {}
        for item in self.client.get_all(refs):
            row = item.to_dict()
            if row and row["kind"] == "account" and not row["conflicted"]:
                result[item.id] = {"name": row["name"], "address": row["address"]}
        return result

    def query_records(self, view, search, account_id, stage, date_basis, start, end, due, offset, limit):
        query_records([], {}, view, search, account_id, stage, date_basis, start, end, due, offset, limit)
        query = filtered(self.namespace.collection("entities"), "buckets", "array_contains", bucket(
            view, account_id, stage
        ))
        if start:
            query = filtered(query, "acquiredOn", ">=", start.isoformat())
        if end:
            query = filtered(query, "acquiredOn", "<", end.isoformat())
        query = query.order_by("acquiredOn", direction=firestore.Query.DESCENDING).order_by(
            "entityId", direction=firestore.Query.DESCENDING
        )
        if not search and due == "all":
            total = self._count(query)
            rows = [s.to_dict() for s in query.offset(offset).limit(limit).stream()]
            accounts = self._account_data(row["accountId"] for row in rows)
            result = query_records(
                [
                    {"id": row["heads"][0], "entityId": row["entityId"], "data": row["queryData"]}
                    for row in rows
                ],
                accounts, view, "", account_id, stage, date_basis, start, end, due, 0, limit,
            )
            result["total"] = total
        else:
            rows = [s.to_dict() for s in query.stream()]
            accounts = self._account_data(row["accountId"] for row in rows)
            result = query_records(
                [
                    {"id": row["heads"][0], "entityId": row["entityId"], "data": row["queryData"]}
                    for row in rows
                ],
                accounts, view, search, account_id, stage, date_basis, start, end, due, offset, limit,
            )
        result["items"] = [{
            **self._revision(item["id"]), "accountName": item["accountName"],
            "accountLocation": item["accountLocation"],
        } for item in result["items"]]
        return result

    def history_page(self, entity_id, kind, offset, limit):
        self._entity(entity_id, kind)
        query = filtered(self.namespace.collection("revisions"), "entityId", "==", entity_id)
        query = query.order_by("createdAt", direction=firestore.Query.DESCENDING).order_by(
            "id", direction=firestore.Query.DESCENDING
        )
        return {
            "items": [self._payload(item.to_dict()) for item in query.offset(offset).limit(limit).stream()],
            "total": self._count(query),
        }

    def read_history(self, entity_id):
        query = filtered(self.namespace.collection("revisions"), "entityId", "==", entity_id)
        return [self._payload(item.to_dict()) for item in query.stream()]

    def snapshot(self):
        for _ in range(3):
            before = self.workspace.get().to_dict()
            namespace = self.workspace.collection("datasets").document(before["activeDataset"])
            entries = [item.to_dict() for item in namespace.collection("revisions").stream()]
            removed = {item.id for item in namespace.collection("recordDeletions").stream()}
            try:
                revisions = self._payloads([entry for entry in entries if entry["entityId"] not in removed])
            except Problem as error:
                changed = self.workspace.get().to_dict()
                if error.code in ("data_removed", "data_altered") and any(
                    before[key] != changed[key] for key in ("activeDataset", "generation", "sequence")
                ):
                    continue
                raise
            after = self.workspace.get().to_dict()
            if all(before[key] == after[key] for key in ("activeDataset", "generation", "sequence")):
                return revisions, before
        raise Problem(
            "Data changed during the backup. Please retry when saves have finished.", 409, "backup_busy"
        )

    def stage(self, revisions):
        from .service_plans import consolidate_plans, plan_entry

        revisions = consolidate_plans(revisions)
        groups = {}
        for raw in revisions:
            groups.setdefault(raw["entityId"], []).append(raw)
        rows = [projection(versions) for versions in groups.values()]
        namespace = self.workspace.collection("datasets").document(uuid4().hex)
        namespace.create({"createdAt": now(), "state": "staging"})
        writes = []
        claims = {}
        model_claims = {}
        payload_hashes = {raw["id"]: digest(raw) for raw in revisions}
        existing_payloads = self._payload_infos(payload_hashes.values())
        for raw in revisions:
            payload = existing_payloads.get(payload_hashes[raw["id"]]) or self._store_payload(raw)
            value = {key: raw[key] for key in (
                "id", "entityId", "entityType", "parents", "createdAt", "actor", "fingerprint",
            )}
            value["hash"] = payload["hash"]
            writes.append((namespace.collection("revisions").document(raw["id"]), value))
        for row in rows:
            writes.append((namespace.collection("entities").document(row["entityId"]), row))
            for name in row.get("headNames", {}).values():
                key = hashlib.sha256(account_name_key(name).encode()).hexdigest()
                (claims if row["kind"] == "account" else model_claims).setdefault(key, set()).add(
                    row["entityId"],
                )
        by_id = {raw["id"]: raw for raw in revisions}
        service_plans = {
            row["entityId"]: plan_entry(by_id[row["heads"][0]])
            for row in rows if row["kind"] == "service_plan" and not row["conflicted"]
        }
        writes.extend((namespace.collection("nextServicePlans").document(key), value)
                      for key, value in service_plans.items())
        writes.extend(
            (namespace.collection("accountNames").document(key), {"owners": sorted(owners)})
            for key, owners in claims.items()
        )
        writes.extend(
            (namespace.collection("modelNames").document(key), {"owners": sorted(owners)})
            for key, owners in model_claims.items()
        )
        for start in range(0, len(writes), 100):
            batch = self.client.batch()
            for ref, value in writes[start:start + 100]:
                batch.create(ref, value)
            batch.commit()
        expected = {raw["id"]: digest(raw) for raw in revisions}
        entries = [item.to_dict() for item in namespace.collection("revisions").stream()]
        actual = {raw["id"]: digest(raw) for raw in self._payloads(entries)}
        actual_rows = {item.id: item.to_dict() for item in namespace.collection("entities").stream()}
        actual_claims = {
            item.id: item.to_dict() for item in namespace.collection("accountNames").stream()
        }
        actual_model_claims = {
            item.id: item.to_dict() for item in namespace.collection("modelNames").stream()
        }
        actual_plans = {item.id: item.to_dict() for item in namespace.collection("nextServicePlans").stream()}
        expected_claims = {key: {"owners": sorted(owners)} for key, owners in claims.items()}
        if (
            actual != expected or actual_rows != {row["entityId"]: row for row in rows}
            or actual_plans != service_plans
            or actual_claims != expected_claims
            or actual_model_claims != {
                key: {"owners": sorted(owners)} for key, owners in model_claims.items()
            }
        ):
            raise Problem(
                "Staged restore verification failed; live data is unchanged.", 503, "restore_verify"
            )
        namespace.update({"state": "verified", "versionHashes": digest(expected)})
        return namespace, {**counters(rows), "servicePlanIndex": 3}
