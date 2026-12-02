from datetime import datetime, timedelta
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from google.cloud import firestore

from backend.app.domain import Problem
from backend.app.firestore_storage import FirestoreRepository
from backend.app.main import create_app
from backend.app.service_plans import new_plan
from backend.app.storage import digest
from backend.tests.test_firestore import client as client
from backend.tests.test_firestore import headers
from backend.tests.test_firestore import repo as repo
from backend.tests.test_firestore import settings as settings
from backend.tests.test_service_records import engineer, manual_plan, save, service, stage


def test_multiple_dates_are_atomic_idempotent_and_independently_editable(client, repo):
    account = save(client, repo, "/accounts", {"name": "Multi-day planning"})
    body = {
        "writeId": uuid4().hex, "entityId": uuid4().hex, "baseRevision": None,
        "data": {"accountId": account["entityId"], "dates": ["2032-12-10", "2032-12-11", "2032-12-12"],
                 "suggestion": "Three separate maintenance days"},
    }
    original, calls = repo._store_payload, 0

    def interrupt(raw):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise Problem("Simulated interruption", 503, "database_unavailable")
        return original(raw)

    with patch.object(repo, "_store_payload", side_effect=interrupt):
        assert client.post("/api/next-service", json=body, headers=headers(repo)).status_code == 503
    assert client.get("/api/next-service").json()["total"] == 0
    response = client.post("/api/next-service", json=body, headers=headers(repo))
    assert response.status_code == 200, response.text
    assert client.post("/api/next-service", json=body, headers=headers(repo)).json()[
        "revision"
    ] == response.json()["revision"]
    rows = client.get("/api/next-service").json()["items"]
    assert [row["nextServiceOn"] for row in rows] == body["data"]["dates"]
    assert len({row["entityId"] for row in rows}) == 3
    assert client.get("/api/service-records").json()["total"] == 0
    manual_plan(client, repo, account["entityId"], nextServiceOn="2033-01-05")
    current = repo.current(rows[1]["entityId"])
    moved, _ = manual_plan(client, repo, account["entityId"], current=current, nextServiceOn="2032-12-14")
    save(client, repo, f"/next-service/{moved['entityId']}/status",
         {"status": "cancelled", "reason": "Not needed"}, moved)
    remaining = client.get("/api/next-service").json()["items"]
    assert [row["nextServiceOn"] for row in remaining] == ["2032-12-10", "2032-12-12", "2033-01-05"]
    assert client.get("/api/next-service?status=all").json()["total"] == 4
    assert client.get("/api/next-service?status=cancelled").json()["total"] == 1
    assert client.get("/api/next-service?status=invalid").status_code == 422


def test_full_date_batch_does_not_limit_total_plans(client, repo):
    account = save(client, repo, "/accounts", {"name": "Full scheduling batch"})
    dates = [
        (datetime(2032, 12, 1) + timedelta(days=index)).date().isoformat()
        for index in range(31)
    ]
    save(client, repo, "/next-service", {
        "accountId": account["entityId"], "dates": list(reversed(dates)),
    })
    plans = client.get("/api/next-service?limit=200").json()["items"]
    assert [plan["nextServiceOn"] for plan in plans] == dates
    assert len({plan["entityId"] for plan in plans}) == 31
    assert repo.control["entityCounts"]["service_plan"] == 31
    manual_plan(client, repo, account["entityId"], nextServiceOn="2033-01-01")
    assert client.get("/api/next-service").json()["total"] == 32


@pytest.mark.parametrize("dates", [[], ["2032-12-10", "2032-12-10"], ["2032-02-30"],
                                 [(datetime(2032, 12, 1) + timedelta(days=index)).date().isoformat()
                                  for index in range(32)]])
def test_invalid_date_batch_never_partially_saves(client, repo, dates):
    account = save(client, repo, "/accounts", {"name": "Invalid scheduling input"})
    save(client, repo, "/next-service", {"accountId": account["entityId"], "dates": dates}, expected=422)
    assert repo.list("service_plan") == []


def test_plan_index_rebuild_preserves_plans_without_converting_record_dates(client, repo):
    worker = engineer(client, repo)
    first = stage(client, repo, service(client, repo, assigned=[worker]), "in_progress")
    first = stage(client, repo, first, "completed", activities="Original service", nextServiceOn="2034-01-02")
    manual, _ = manual_plan(client, repo, first["data"]["accountId"], nextServiceOn="2034-02-02")
    original = [raw for raw in repo.snapshot()[0]
                if raw["entityType"] != "service_plan" or raw["entityId"] == manual["entityId"]]
    namespace, stats = repo.stage(original)
    repo.workspace.update({
        **stats, "activeDataset": namespace.id, "servicePlanIndex": firestore.DELETE_FIELD,
        "viewIndex": {"dataset": namespace.id, "version": 4, "sequence": repo.control["sequence"]},
    })
    interruption = Problem("Interrupted index rebuild", 503, "database_unavailable")
    with patch.object(repo, "list", side_effect=interruption):
        with pytest.raises(Problem, match="Interrupted index rebuild"):
            repo.sync()
    assert repo.workspace.get().to_dict().get("servicePlanIndex") != 3
    repo.sync()
    plans = client.get("/api/next-service").json()["items"]
    assert len(plans) == 1 and plans[0]["nextServiceOn"] == "2034-02-02"
    assert plans[0]["entityId"] == manual["entityId"]
    after = {raw["id"]: digest(raw) for raw in repo.snapshot()[0]}
    assert after == {raw["id"]: digest(raw) for raw in original}
    assert repo.control["servicePlanIndex"] == 3
    repo.sync()
    assert {raw["id"]: digest(raw) for raw in repo.snapshot()[0]} == after
    save(client, repo, f"/service-records/{first['entityId']}/discard", {"reason": "History retained"}, first)
    assert client.get("/api/next-service").json()["items"] == plans


def test_duplicate_dates_block_the_entire_batch_moves_and_reopening(client, repo):
    account = save(client, repo, "/accounts", {"name": "Unique scheduled dates"})
    first, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-13",
                           suggestion="Keep the original notes")
    second, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-14")
    original = client.get("/api/next-service").json()["items"]
    response = save(client, repo, "/next-service", {
        "accountId": account["entityId"], "dates": ["2032-12-15", "2032-12-13"],
        "suggestion": "Do not replace original notes",
    }, expected=409)
    assert response.json()["error"]["code"] == "duplicate_service_plan"
    assert "2032-12-13" in response.json()["error"]["message"]
    assert client.get("/api/next-service").json()["items"] == original
    save(client, repo, f"/next-service/{second['entityId']}", {
        "accountId": account["entityId"], "nextServiceOn": "2032-12-13",
    }, second, "PATCH", expected=409)
    assert repo.current(second["entityId"]) == second
    first = save(client, repo, f"/next-service/{first['entityId']}/status",
                 {"status": "cancelled", "reason": "Rebook separately"}, first)
    replacement, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-13")
    save(client, repo, f"/next-service/{first['entityId']}/status",
         {"status": "scheduled"}, first, expected=409)
    assert not repo.current(first["entityId"])["data"]["active"]
    save(client, repo, f"/next-service/{replacement['entityId']}/status",
         {"status": "completed"}, replacement)
    save(client, repo, f"/next-service/{first['entityId']}/status", {"status": "scheduled"}, first)
    other = save(client, repo, "/accounts", {"name": "Another scheduled customer"})
    manual_plan(client, repo, other["entityId"], nextServiceOn="2032-12-13")
    assert client.get("/api/next-service").json()["total"] == 3


def test_completion_keeps_an_existing_plan_without_overwriting_notes(client, repo):
    account = save(client, repo, "/accounts", {"name": "Already planned follow-up"})
    plan, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-13",
                          suggestion="Keep the original notes")
    visit = stage(client, repo, service(client, repo, account, [engineer(client, repo)]), "in_progress")
    body = {
        "writeId": uuid4().hex, "entityId": visit["entityId"], "baseRevision": visit["id"],
        "data": {"status": "completed", "activities": "Service finished", "nextServiceOn": "2032-12-13",
                 "suggestion": "Different advice must not overwrite the plan"},
    }
    response = client.post(f"/api/service-records/{visit['entityId']}/stage",
                           json=body, headers=headers(repo))
    assert response.status_code == 200, response.text
    assert response.json()["revision"]["data"]["status"] == "completed"
    assert "already scheduled" in response.json()["warning"]
    assert repo.current(plan["entityId"]) == plan
    assert len(repo.list("service_plan")) == 1
    assert client.post(f"/api/service-records/{visit['entityId']}/stage",
                       json=body, headers=headers(repo)).json()["revision"] == response.json()["revision"]


def test_competing_plan_created_after_preparation_is_rejected(client, repo, settings):
    account = save(client, repo, "/accounts", {"name": "Competing plan creation"})
    other_repo = FirestoreRepository(settings)
    store = repo._store_payload
    with TestClient(create_app(settings, other_repo)) as other:
        def reserve_before_commit(raw):
            manual_plan(other, other_repo, account["entityId"], nextServiceOn="2032-12-13")
            return store(raw)

        with patch.object(repo, "_store_payload", side_effect=reserve_before_commit):
            save(client, repo, "/next-service", {
                "accountId": account["entityId"], "dates": ["2032-12-13"],
            }, expected=409)
    assert client.get("/api/next-service").json()["total"] == 1
    assert len(repo.list("service_plan")) == 1


def duplicate_plan_history(repo, plan):
    revisions = repo.snapshot()[0]
    for index in (1, 2):
        extra = new_plan(plan, plan["data"]["nextServiceOn"], entity_id=uuid4().hex)
        created = datetime.fromisoformat(plan["createdAt"]) + timedelta(seconds=index)
        extra["createdAt"] = created.isoformat()
        extra["data"]["suggestion"] = f"Retained duplicate note {index}"
        revisions.append(extra)
    return revisions


def test_duplicate_upgrade_resumes_and_preserves_every_original_revision(client, repo):
    account = save(client, repo, "/accounts", {"name": "Existing duplicate plans"})
    first, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-12-13")
    original = duplicate_plan_history(repo, first)
    with patch("backend.app.service_plans.consolidate_plans", side_effect=lambda rows: rows):
        namespace, stats = repo.stage(original)
    repo.workspace.update({
        **stats, "activeDataset": namespace.id, "servicePlanIndex": 2,
        "viewIndex": {"dataset": namespace.id, "version": 5, "sequence": repo.control["sequence"]},
    })
    interruption = Problem("Interrupted index rebuild", 503, "database_unavailable")
    with patch.object(repo, "list", side_effect=interruption):
        with pytest.raises(Problem, match="Interrupted index rebuild"):
            repo.sync()
    repo.sync()
    rows = client.get("/api/next-service").json()["items"]
    assert len(rows) == 1 and rows[0]["entityId"] == first["entityId"]
    cancelled = client.get("/api/next-service?status=cancelled").json()["items"]
    assert {row["suggestion"] for row in cancelled} == {
        "Retained duplicate note 1", "Retained duplicate note 2",
    }
    after = {raw["id"]: digest(raw) for raw in repo.snapshot()[0]}
    assert len(after) == len(original) + 2
    assert all(after[raw["id"]] == digest(raw) for raw in original)
    for row in cancelled:
        current = repo.current(row["entityId"])
        assert current["action"] == "consolidate_duplicate_plan"
        assert first["entityId"] in current["reason"]
    repo.sync()
    assert {raw["id"]: digest(raw) for raw in repo.snapshot()[0]} == after
