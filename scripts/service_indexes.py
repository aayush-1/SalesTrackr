"""Read-only deployment gate for the indexes required by service management."""

import argparse
import json
import shutil
import subprocess
from pathlib import Path


def required_indexes():
    config = json.loads((Path(__file__).resolve().parents[1] / "firestore.indexes.json").read_text())
    fields = {"serviceCreatedAt", "serviceTarget", "serviceRecordId", "nameSort", "status"}
    return [row for row in config["indexes"] if row["collectionGroup"] == "nextServicePlans"
            or row["collectionGroup"] == "entities"
            and any(field["fieldPath"] in fields for field in row["fields"])]


def signature(row):
    group = row.get("collectionGroup") or row["name"].split("/collectionGroups/")[1].split("/")[0]
    fields = [(field["fieldPath"], field.get("order", field.get("arrayConfig")))
              for field in row["fields"] if field["fieldPath"] != "__name__"]
    return group, row["queryScope"], tuple(fields)


def missing_indexes(existing):
    ready = {signature(row) for row in existing if row.get("state") == "READY"}
    return [row for row in required_indexes() if signature(row) not in ready]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--database", default="(default)")
    args = parser.parse_args()
    command = [shutil.which("gcloud") or "gcloud", "firestore", "indexes", "composite", "list",
               f"--project={args.project}", f"--database={args.database}", "--format=json", "--quiet"]
    existing = json.loads(subprocess.check_output(command, text=True))
    missing = missing_indexes(existing)
    if missing:
        print("Service indexes are missing or not READY. An authorized index administrator must create "
              "these declarations from firestore.indexes.json and wait for READY before deployment:")
        print(json.dumps(missing, indent=2))
        raise SystemExit(1)
    print("All service-management indexes are READY.")


if __name__ == "__main__":
    main()
