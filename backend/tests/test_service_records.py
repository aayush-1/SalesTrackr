from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app.domain import ServiceFields, today
from backend.app.firestore_storage import FirestoreRepository
from backend.app.main import create_app
from backend.tests.test_firestore import client as client
from backend.tests.test_firestore import headers, write
from backend.tests.test_firestore import repo as repo
from backend.tests.test_firestore import settings as settings
from backend.tests.test_shared_backups import shared as shared


def save(client, repo, path, data, current=None, method="POST", expected=200):
    response, _ = write(client, repo, "", data, current=current, route="/api" + path, method=method)
    assert response.status_code == expected, response.text
    return response.json()["revision"] if expected == 200 else response


def engineer(client, repo, **values):
    return save(client, repo, "/engineers", {
        "name": "Sample engineer", "phone": "555-0100", "engineerType": "mechanical", **values,
    })


def service(client, repo, account=None, assigned=None, **values):
    account = account or save(client, repo, "/accounts", {"name": f"Service customer {uuid4().hex}"})
    return save(client, repo, "/service-records", {
        "accountId": account["entityId"], "engineerIds": [row["entityId"] for row in assigned or []],
        "issueType": "breakdown", "coverage": "chargeable", **values,
    })


def stage(client, repo, row, status, **values):
    return save(client, repo, f"/service-records/{row['entityId']}/stage",
                {"status": status, **values}, current=row)


def edit(client, repo, row, **values):
    data = {key: value for key, value in row["data"].items() if key in ServiceFields.model_fields}
    return save(client, repo, f"/service-records/{row['entityId']}", {**data, **values}, row, "PATCH")


def test_engineers_services_dates_and_retained_assignments(client, repo):
    for values in ({"name": ""}, {"phone": ""}, {"engineerType": "programming"}):
        save(client, repo, "/engineers", {
            "name": "Sample", "phone": "555", "engineerType": "mechanical", **values,
        }, expected=422)
    worker = engineer(client, repo)
    helper = engineer(client, repo, name="Electrical sample", engineerType="both")
    record = service(client, repo)
    save(client, repo, f"/service-records/{record['entityId']}/stage",
         {"status": "in_progress"}, record, expected=422)
    record = edit(client, repo, record, engineerIds=[worker["entityId"], helper["entityId"]])
    before = repo.control["dashboard"]
    record = stage(client, repo, record, "in_progress")
    save(client, repo, f"/service-records/{record['entityId']}/stage",
         {"status": "completed"}, record, expected=422)
    record = stage(client, repo, record, "completed", activities="Cleaned and lubricated")
    completed_at = record["data"]["completedAt"]
    worker = save(client, repo, f"/engineers/{worker['entityId']}", {
        **worker["data"], "active": False,
    }, worker, "PATCH")
    record = edit(client, repo, record, customerFeedback="Working normally")
    assert record["data"]["completedAt"] == completed_at
    assert record["data"]["engineers"][0]["name"] == "Sample engineer"
    assert client.get("/api/engineers").json()["total"] == 1
    assert client.get("/api/engineers?active=all").json()["total"] == 2
    assert client.get("/api/service-records?engineerId=" + helper["entityId"]).json()["total"] == 1
    assert repo.control["dashboard"] == before
    assert repo.list("sent_part") == []
    save(client, repo, f"/service-records/{record['entityId']}/stage", {
        "status": "completed", "reason": "Correct future date",
        "finishedOn": (today() + timedelta(days=1)).isoformat(),
    }, record, expected=422)


def test_current_plan_replacement_clear_reopen_and_backdating(client, repo):
    worker = engineer(client, repo)
    account = save(client, repo, "/accounts", {"name": "Plan customer"})
    earlier = service(client, repo, account, [worker])
    earlier = stage(client, repo, earlier, "in_progress", startOn=(today() - timedelta(days=5)).isoformat())
    earlier = stage(client, repo, earlier, "completed", finishedOn=(today() - timedelta(days=4)).isoformat(),
                    activities="First visit", nextServiceOn=(today() + timedelta(days=30)).isoformat())
    assert client.get("/api/next-service").json()["items"][0]["entityId"] == earlier["entityId"]
    newer = service(client, repo, account, [worker])
    assert client.get("/api/next-service").json()["total"] == 1
    newer = stage(client, repo, newer, "in_progress")
    newer = stage(client, repo, newer, "completed", activities="No further visit needed")
    assert client.get("/api/next-service").json()["total"] == 0
    earlier = edit(client, repo, earlier, suggestion="An edited old suggestion must not win")
    assert client.get("/api/next-service").json()["total"] == 0
    newer = stage(client, repo, newer, "in_progress", reason="Reopen for inspection")
    assert client.get("/api/next-service").json()["items"][0]["entityId"] == earlier["entityId"]
    save(client, repo, f"/service-records/{earlier['entityId']}/discard",
         {"reason": "Duplicate historical visit"}, earlier)
    assert client.get("/api/next-service").json()["total"] == 0


def test_upload_lock_and_service_write_retries(client, repo):
    record = service(client, repo)
    response, body = write(client, repo, "", {
        "accountId": record["data"]["accountId"], "issueType": "breakdown", "coverage": "amc",
    }, route="/api/service-records")
    assert response.status_code == 200
    retry = client.post("/api/service-records", json=body, headers=headers(repo))
    assert retry.json()["revision"] == response.json()["revision"]
    assert client.get("/api/service-records?limit=1&offset=1").json()["total"] == 2
    assert client.get("/api/service-records?dateBasis=invalid").status_code == 422


@pytest.mark.parametrize("query", ["engineerType=programming", "active=invalid"])
def test_invalid_engineer_filters(client, query):
    assert client.get("/api/engineers?" + query).status_code == 422


def test_service_summary_counts_current_stages_once_and_matches_lists(client, repo):
    assert client.get("/api/service-records/summary").json()["counts"] == {
        "leads": 0, "in-progress": 0, "completed": 0, "discarded": 0,
    }
    worker = engineer(client, repo)
    lead = service(client, repo, assigned=[worker])
    working = stage(client, repo, service(client, repo, assigned=[worker]), "in_progress")
    finished = stage(client, repo, service(client, repo, assigned=[worker]), "in_progress")
    finished = stage(client, repo, finished, "completed", activities="Inspection complete")
    discarded = service(client, repo)
    save(client, repo, f"/service-records/{discarded['entityId']}/discard",
         {"reason": "Mistaken enquiry"}, discarded)
    initial = client.get("/api/service-records/summary").json()["counts"]
    assert initial == {"leads": 1, "in-progress": 1, "completed": 1, "discarded": 1}
    for view, status in (("leads", "lead"), ("in-progress", "in_progress"),
                         ("completed", "completed"), ("discarded", "")):
        listing = client.get("/api/service-records", params={
            "status": status, "discarded": str(view == "discarded").lower(), "limit": 1,
        }).json()
        assert listing["total"] == initial[view]
    stage(client, repo, working, "completed", activities="Finished work")
    stage(client, repo, finished, "in_progress", reason="Reopened for inspection")
    save(client, repo, f"/service-records/{lead['entityId']}/discard",
         {"reason": "Cancelled service request"}, lead)
    assert client.get("/api/service-records/summary").json()["counts"] == {
        "leads": 0, "in-progress": 1, "completed": 1, "discarded": 2,
    }


def test_service_summary_retries_if_another_session_changes_stage(client, repo, settings):
    worker = engineer(client, repo)
    lead = service(client, repo, assigned=[worker])
    other_repo = FirestoreRepository(settings)
    original_count, changed = repo._count, False
    with TestClient(create_app(settings, other_repo)) as other:
        def count(query):
            nonlocal changed
            total = original_count(query)
            if not changed:
                changed = True
                stage(other, other_repo, lead, "in_progress")
            return total

        with patch.object(repo, "_count", side_effect=count):
            response = client.get("/api/service-records/summary")
    assert response.status_code == 200, response.text
    assert response.json()["counts"] == {"leads": 0, "in-progress": 1, "completed": 0, "discarded": 0}


def test_concurrent_completion_and_engineer_reference_fence(client, repo, settings):
    worker = engineer(client, repo)
    account = save(client, repo, "/accounts", {"name": "Concurrent service account"})
    first = stage(client, repo, service(client, repo, account, [worker]), "in_progress")
    second = stage(client, repo, service(client, repo, account, [worker]), "in_progress")
    other_repo = FirestoreRepository(settings)
    with TestClient(create_app(settings, other_repo)) as other:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(stage, app, store, row, "completed", activities="Concurrent completion",
                            nextServiceOn=(today() + timedelta(days=30)).isoformat())
                for app, store, row in ((client, repo, first), (other, other_repo, second))
            ]
            completed = [future.result() for future in futures]
        winner = max(completed, key=lambda row: (row["data"]["finishedOn"],
                                                row["data"]["completedAt"], row["entityId"]))
        assert client.get("/api/next-service").json()["items"][0]["entityId"] == winner["entityId"]
        lead = service(client, repo, account, [worker])
        original = repo._store_payload

        def concurrently_deactivate(revision):
            if revision["entityType"] == "service_record":
                save(other, other_repo, f"/engineers/{worker['entityId']}",
                     {**worker["data"], "active": False}, worker, "PATCH")
            return original(revision)

        with patch.object(repo, "_store_payload", side_effect=concurrently_deactivate):
            save(client, repo, f"/service-records/{lead['entityId']}/stage",
                 {"status": "in_progress"}, lead, expected=409)
        assert repo.current(lead["entityId"])["data"]["status"] == "lead"


def test_machine_ownership_routing_lock_and_distinct_plans(shared):
    client, repo, _ = shared
    model = save(client, repo, "/models", {"name": "Service test press"})
    account = save(client, repo, "/accounts", {"name": "Machine service customer"})
    machine_id = uuid4().hex
    account = save(client, repo, f"/accounts/{account['entityId']}/machines/{machine_id}", {
        "id": machine_id, "name": "Press One", "modelId": model["entityId"], "serialNumber": "DEMO-001",
    }, account, "PUT")
    worker = engineer(client, repo)
    common = service(client, repo, account, [worker])
    machine = service(client, repo, account, [worker], machineId=machine_id)
    for row in (common, machine):
        row = stage(client, repo, row, "in_progress")
        stage(client, repo, row, "completed", activities="Service",
              nextServiceOn=(today() + timedelta(days=30)).isoformat())
    assert client.get("/api/next-service").json()["total"] == 2
    assert client.get("/api/next-service?machineId=common").json()["total"] == 1
    from backend.tests.test_service_files import upload
    pending = service(client, repo, account)
    prepared, _ = upload(client, repo, pending)
    locked = prepared["saved"]["revision"]
    data = {key: value for key, value in locked["data"].items() if key in ServiceFields.model_fields}
    save(client, repo, f"/service-records/{pending['entityId']}",
         {**data, "machineId": machine_id}, locked, "PATCH", expected=422)
    another = save(client, repo, "/accounts", {"name": "Other machine customer"})
    save(client, repo, "/service-records", {
        "accountId": another["entityId"], "machineId": machine_id,
        "issueType": "breakdown", "coverage": "amc",
    }, expected=422)
