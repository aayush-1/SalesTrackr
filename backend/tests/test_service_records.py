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


def manual_plan(client, repo, account_id, machine_id=None, current=None, **values):
    day = values.pop("nextServiceOn", (today() + timedelta(days=14)).isoformat())
    body = {
        "writeId": uuid4().hex, "entityId": current["entityId"] if current else uuid4().hex,
        "baseRevision": current["id"] if current else None,
        "data": {"accountId": account_id, "machineId": machine_id,
                 **({"nextServiceOn": day} if current else {"dates": [day]}), **values},
    }
    response = client.request(
        "PATCH" if current else "POST",
        f"/api/next-service/{current['entityId']}" if current else "/api/next-service",
        json=body, headers=headers(repo),
    )
    assert response.status_code == 200, response.text
    return response.json()["revision"], body


def test_updates_only_can_change_existing_plans_but_not_schedule_through_visits(client, repo):
    visit = service(client, repo, assigned=[engineer(client, repo)])
    account = visit["data"]["accountId"]
    plan, _ = manual_plan(client, repo, account)
    assert client.put("/api/settings/access", headers=headers(repo), json={
        "roles": [{"id": "updates", "name": "Updates", "permissions": ["service.update"]}],
        "users": [{"email": "visits@gmail.com", "roles": ["updates"]}],
    }).is_success
    client.cookies.set("trackr-demo-None", "visits@gmail.com")
    revised, _ = manual_plan(client, repo, account, current=plan, suggestion="Check filters")
    assert revised["data"]["suggestion"] == "Check filters"
    status = f"/next-service/{plan['entityId']}/status"
    cancelled = save(client, repo, status, {"status": "cancelled", "reason": "Reschedule"}, revised)
    assert save(client, repo, status, {"status": "scheduled"}, cancelled)["data"]["active"]
    visit = stage(client, repo, visit, "in_progress")
    path = f"/service-records/{visit['entityId']}"
    data = {"status": "completed", "activities": "Checked", "nextServiceOn": "2035-01-02"}
    save(client, repo, path + "/stage", data, visit, expected=403)
    visit = stage(client, repo, visit, "completed", activities="Checked")
    fields = {key: value for key, value in visit["data"].items() if key in ServiceFields.model_fields}
    save(client, repo, path, {**fields, "nextServiceOn": "2035-01-02"}, visit, "PATCH", expected=403)
    assert edit(client, repo, visit, activities="Updated")["data"]["activities"] == "Updated"


def test_manual_plan_without_visit_edit_remove_retry_and_stale_save(client, repo):
    account = save(client, repo, "/accounts", {"name": "Manual planning customer"})
    dashboard = repo.control["dashboard"]
    plan, body = manual_plan(client, repo, account["entityId"], suggestion="Routine lubrication")
    retry = client.post("/api/next-service", json=body, headers=headers(repo))
    assert retry.json()["revision"] == plan
    scheduled = client.get("/api/next-service").json()["items"][0]
    assert scheduled["status"] == "scheduled" and scheduled["revisionId"] == plan["id"]
    assert "serviceRecordId" not in scheduled and scheduled["suggestion"] == "Routine lubrication"
    assert client.get("/api/service-records").json()["total"] == 0
    assert repo.control["dashboard"] == dashboard
    changed, edit_body = manual_plan(
        client, repo, account["entityId"], current=plan, nextServiceOn="2033-02-28",
    )
    assert client.get("/api/next-service?start=2033-02-01&end=2033-02-28").json()["total"] == 1
    assert client.get("/api/next-service?start=2033-03-01").json()["total"] == 0
    stale = {**edit_body, "writeId": uuid4().hex}
    assert client.patch(f"/api/next-service/{plan['entityId']}",
                        json=stale, headers=headers(repo)).status_code == 409
    cancelled = save(client, repo, f"/next-service/{changed['entityId']}/status",
                     {"status": "cancelled", "reason": "Customer cancelled the proposed date"}, changed)
    assert client.get("/api/next-service").json()["total"] == 0
    assert len(repo.read_history(changed["entityId"])) == 3
    resumed = save(client, repo, f"/next-service/{changed['entityId']}/status",
                   {"status": "scheduled"}, cancelled)
    assert resumed["data"]["active"] and resumed["entityId"] == plan["entityId"]


def test_service_completion_adds_a_plan_without_linking_or_overwriting_other_plans(client, repo):
    worker = engineer(client, repo)
    account = save(client, repo, "/accounts", {"name": "Manual and completed plans"})
    visit = stage(client, repo, service(client, repo, account, [worker]), "in_progress")
    visit = stage(client, repo, visit, "completed", activities="First visit", nextServiceOn="2032-01-10")
    manual, _ = manual_plan(client, repo, account["entityId"], nextServiceOn="2032-02-10")
    visit = edit(client, repo, visit, suggestion="Edited notes do not reschedule a manual plan")
    plans = client.get("/api/next-service").json()["items"]
    assert len(plans) == 2 and manual["entityId"] in {row["entityId"] for row in plans}
    assert all("serviceRecordId" not in row and row["entityId"] != visit["entityId"] for row in plans)
    next_visit = stage(client, repo, service(client, repo, account, [worker]), "in_progress")
    next_visit = stage(client, repo, next_visit, "completed", activities="No follow-up needed")
    assert client.get("/api/next-service").json()["items"] == plans
    visit = edit(client, repo, visit, nextServiceOn=None)
    stage(client, repo, visit, "in_progress", reason="Inspect again")
    save(client, repo, f"/service-records/{next_visit['entityId']}/discard",
         {"reason": "Historical correction"}, next_visit)
    assert client.get("/api/next-service").json()["items"] == plans
    save(client, repo, f"/next-service/{manual['entityId']}/status", {"status": "completed"}, manual)
    assert client.get("/api/next-service").json()["total"] == 1
    finished_plans = client.get("/api/next-service?status=completed").json()["items"]
    assert finished_plans[0]["entityId"] == manual["entityId"]
    assert repo.current(visit["entityId"])["data"]["status"] == "in_progress"


def test_manual_machine_plan_ownership_and_common_are_separate(shared):
    client, repo, _ = shared
    model = save(client, repo, "/models", {"name": "Manual plan model"})
    account = save(client, repo, "/accounts", {"name": "Manual machine customer"})
    machine_id = uuid4().hex
    account = save(client, repo, f"/accounts/{account['entityId']}/machines/{machine_id}", {
        "id": machine_id, "name": "Press", "modelId": model["entityId"], "serialNumber": "PLAN-001",
    }, account, "PUT")
    common, _ = manual_plan(client, repo, account["entityId"])
    machine, body = manual_plan(client, repo, account["entityId"], machine_id)
    rows = client.get("/api/next-service", params={"accountId": account["entityId"]}).json()["items"]
    assert {row["entityId"] for row in rows} == {common["entityId"], machine["entityId"]}
    assert client.get("/api/next-service", params={"machineId": machine_id}).json()["items"][0][
        "machineName"
    ] == "Press - PLAN-001"
    another = save(client, repo, "/accounts", {"name": "Different planning customer"})
    invalid = {**body, "writeId": uuid4().hex, "entityId": uuid4().hex, "baseRevision": None,
               "data": {**body["data"], "accountId": another["entityId"]}}
    assert client.post("/api/next-service", json=invalid, headers=headers(repo)).status_code == 422


def test_manual_plan_concurrent_edit_is_fenced(client, repo, settings):
    account = save(client, repo, "/accounts", {"name": "Concurrent manual date"})
    _, body = manual_plan(client, repo, account["entityId"])
    current = repo.current(body["entityId"])
    other_repo = FirestoreRepository(settings)
    original = repo._store_payload
    with TestClient(create_app(settings, other_repo)) as other:
        def concurrent_edit(revision):
            manual_plan(other, other_repo, account["entityId"], current=current, nextServiceOn="2033-06-05")
            return original(revision)

        with patch.object(repo, "_store_payload", side_effect=concurrent_edit):
            response = client.patch(f"/api/next-service/{current['entityId']}", json={
                **body, "writeId": uuid4().hex, "baseRevision": current["id"],
                "data": {"accountId": account["entityId"], "nextServiceOn": "2033-06-10"},
            }, headers=headers(repo))
    assert response.status_code == 409
    assert client.get("/api/next-service").json()["items"][0]["nextServiceOn"] == "2033-06-05"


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


def test_completed_visits_do_not_clear_existing_plans(client, repo):
    worker = engineer(client, repo)
    account = save(client, repo, "/accounts", {"name": "Plan customer"})
    earlier = service(client, repo, account, [worker])
    earlier = stage(client, repo, earlier, "in_progress", startOn=(today() - timedelta(days=5)).isoformat())
    earlier = stage(client, repo, earlier, "completed", finishedOn=(today() - timedelta(days=4)).isoformat(),
                    activities="First visit", nextServiceOn=(today() + timedelta(days=30)).isoformat())
    scheduled = client.get("/api/next-service").json()["items"]
    assert len(scheduled) == 1
    newer = service(client, repo, account, [worker])
    assert client.get("/api/next-service").json()["total"] == 1
    newer = stage(client, repo, newer, "in_progress")
    newer = stage(client, repo, newer, "completed", activities="No further visit needed")
    assert client.get("/api/next-service").json()["items"] == scheduled
    earlier = edit(client, repo, earlier, suggestion="An edited old suggestion must not win")
    assert client.get("/api/next-service").json()["items"] == scheduled
    newer = stage(client, repo, newer, "in_progress", reason="Reopen for inspection")
    assert client.get("/api/next-service").json()["items"] == scheduled
    save(client, repo, f"/service-records/{earlier['entityId']}/discard",
         {"reason": "Duplicate historical visit"}, earlier)
    assert client.get("/api/next-service").json()["items"] == scheduled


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
        assert len(completed) == 2
        assert all(row["data"]["status"] == "completed" for row in completed)
        assert client.get("/api/next-service").json()["total"] == 1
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
