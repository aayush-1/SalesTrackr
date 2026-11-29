"""Seed an isolated, credential-free local service workspace through the application API."""

import hashlib
import io
import os
from datetime import timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
from reportlab.pdfgen import canvas

from backend.app.config import Settings
from backend.app.domain import today
from backend.app.main import create_app


def seed():
    settings = Settings.load()
    if (settings.mode != "demo" or settings.storage_backend != "firestore"
            or settings.firestore_project != "demo-service-local"
            or settings.manufacturing_project != "demo-service-local"
            or settings.firestore_workspace != "service-sales-local"
            or settings.manufacturing_workspace != "service-products-local"
            or settings.manufacturing_backup_storage != "local"
            or os.getenv("FIRESTORE_EMULATOR_HOST") not in ("127.0.0.1:8085", "localhost:8085")
            or os.getenv("GOOGLE_TOKEN_JSON")):
        raise RuntimeError("Use only the dedicated credential-free localhost service preview.")
    with TestClient(create_app(settings)) as client:
        repo = client.app.state.repo
        if repo.list("account") or repo.list("engineer"):
            print("Existing local service preview retained; no data overwritten.")
            return
        headers = {"X-SalesTrackr-Request": "1", "X-SalesTrackr-Generation": repo.generation}

        def send(path, data, row=None, method="POST"):
            response = client.request(method, "/api" + path, headers=headers, json={
                "writeId": uuid4().hex, "entityId": row["entityId"] if row else uuid4().hex,
                "baseRevision": row["id"] if row else None, "data": data,
            })
            if response.status_code != 200:
                raise RuntimeError(response.text)
            return response.json()

        workers = [send("/engineers", {
            "name": f"Sample {name} Engineer", "phone": f"555-010{index}", "engineerType": kind,
        })["revision"] for index, (kind, name) in enumerate((
            ("mechanical", "Mechanical"), ("electrical", "Electrical"), ("both", "Multi-skilled"),
        ))]
        model = send("/models", {"name": "Demo press"})["revision"]
        account = send("/accounts", {"name": "Demo Precision Works",
                                    "notes": "Synthetic local service preview only."})["revision"]
        machine_id = uuid4().hex
        account = send(f"/accounts/{account['entityId']}/machines/{machine_id}", {
            "id": machine_id, "name": "Demo Press One", "modelId": model["entityId"],
            "serialNumber": "DEMO-SERVICE-001",
        }, account, "PUT")["revision"]
        completed = None
        for index, (machine, coverage, issue) in enumerate((
            (machine_id, "amc", "preventive_with_spares"),
            (None, "chargeable", "preventive_without_spares"),
            (None, "complimentary", "breakdown"),
        )):
            row = send("/service-records", {
                "accountId": account["entityId"], "machineId": machine,
                "engineerIds": [worker["entityId"] for worker in workers[:2]],
                "issueType": issue, "coverage": coverage,
                "issueDescription": "Synthetic service visit for local preview.",
            })["revision"]
            if index == 2:
                continue
            path = f"/service-records/{row['entityId']}/stage"
            row = send(path, {"status": "in_progress",
                             "startOn": (today() - timedelta(days=7)).isoformat()}, row)["revision"]
            row = send(path, {
                "status": "completed", "finishedOn": (today() - timedelta(days=6)).isoformat(),
                "activities": "Inspected bearings, cleaned filters, lubricated moving parts. "
                              "Spares described here do not deduct inventory.",
                "suggestion": "Inspect the filter after 30 operating days; replace if airflow falls.",
                "nextServiceOn": (today() + timedelta(days=30 if index == 0 else -2)).isoformat(),
            }, row)["revision"]
            completed = row
        output = io.BytesIO()
        document = canvas.Canvas(output)
        document.drawString(60, 790, "SalesTrackr - synthetic service report")
        document.drawString(60, 760, "Demo Precision Works / Common")
        document.drawString(60, 730, "Filters cleaned; bearings inspected; lubrication completed.")
        document.save()
        content = output.getvalue()
        path = f"/service-records/{completed['entityId']}/uploads"
        prepared = send(path, {"name": "sample-service-report.pdf", "size": len(content),
                               "sha256": hashlib.sha256(content).hexdigest()}, completed)
        result = client.put(f"/api{path}/{prepared['operation']['id']}/content",
                            headers=headers, content=content)
        if result.status_code != 200:
            raise RuntimeError(result.text)
        print("Service preview ready: three engineers, three visits, two current plans, and a sample PDF.")


if __name__ == "__main__":
    seed()
