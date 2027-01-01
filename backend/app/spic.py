from .domain import RecordData


def account_spic(repository, account_id):
    rows = repository.query_contacts(account_id) if hasattr(repository, "query_contacts") else [
        row for row in repository.list("contact") if row["data"]["accountId"] == account_id
    ]
    return sorted([
        row for row in rows if row["data"].get("spicPercentage") is not None
    ], key=lambda row: (row["data"]["name"].casefold(), row["entityId"]))


def snapshots(contacts):
    return [{
        "contactId": contact["entityId"], "contactName": contact["data"]["name"],
        "contactPhone": contact["data"].get("phone", ""), "percentage": contact["data"]["spicPercentage"],
        "paid": False, "paidOn": None,
    } for contact in contacts]


def checked_order(repository, data):
    if data.get("spicChecked") or data.get("paymentReceived") or data.get("discarded"):
        return RecordData.model_validate(data)
    if "order_received" not in data["stageDates"]:
        return RecordData.model_validate(data)
    contacts = account_spic(repository, data["accountId"])
    return RecordData.model_validate({
        **data, "spicChecked": True,
        "spics": snapshots(contacts), "spic": None,
    })


def order_spic_preview(repository, data):
    if data.get("spicChecked") or data.get("paymentReceived") or data.get("discarded"):
        return RecordData.model_validate(data).model_dump(mode="json")["spics"]
    return snapshots(account_spic(repository, data["accountId"]))
