from collections import defaultdict

from fastapi import APIRouter, Query, Response
from google.cloud.firestore_v1.base_query import FieldFilter

from .domain import Identifier, Problem
from .firestore_storage import bucket
from .inventory import project_stock, source_key


def order_demand(repo, namespace):
    orders = namespace.collection("entities").where(
        filter=FieldFilter("buckets", "array_contains", bucket("orders")),
    ).select(["accountId"])
    accounts = {row.id: row.get("accountId") for row in orders.stream()}
    refs = [repo.ref("inventorySources", source_key("sale", key)) for key in accounts]
    demand = defaultdict(list)
    if refs:
        for row in repo.client.get_all(refs, field_paths=["sourceId", "demand"]):
            if row.exists:
                for product_id, quantity in row.get("demand").items():
                    demand[product_id].append({"recordId": row.get("sourceId"), "quantity": quantity})
    for lines in demand.values():
        lines.sort(key=lambda line: (-line["quantity"], line["recordId"]))
    return demand, accounts


def order_shortages(repo, namespace):
    demand, _ = order_demand(repo, namespace)
    if not demand:
        return []
    products = []
    for row in repo.client.get_all([repo.ref("products", key) for key in demand]):
        lines = demand[row.id]
        required = sum(line["quantity"] for line in lines)
        product = project_stock({**row.to_dict(), "requiredQuantity": required})
        if product["hasShortage"]:
            products.append({**product, "salesCount": len(lines), "sales": lines[:5]})
    return sorted(products, key=lambda product: (product["nameKey"], product["id"]))


def inventory_router(get_repo):
    router = APIRouter(prefix="/inventory")

    def report(shortages, offset, limit, *, repo=None, max_rows=None):
        repo = repo or get_repo()
        for _ in range(3):
            before = repo.workspace.get().to_dict()
            if shortages:
                sales = repo.client.collection("workspaces").document(repo.settings.firestore_workspace)
                start = sales.get().to_dict()
                rows = order_shortages(repo, sales.collection("datasets").document(start["activeDataset"]))
                total = len(rows)
                page = rows[offset:offset + limit]
            else:
                query = (
                    repo.collection("products")
                    .where(filter=FieldFilter("belowMinimum", "==", True))
                    .order_by("nameKey")
                    .order_by("__name__")
                )
                total = query.count().get()[0][0].value
                page = (row.to_dict() for row in query.offset(offset).limit(limit).stream())
            if max_rows is not None and total > max_rows:
                raise Problem("Too many products for one PDF.", 413, "report_size")
            items = []
            for product in page:
                jobs = (
                    repo.collection("manufacturingRecords")
                    .where(
                        filter=FieldFilter("productId", "==", product["id"]),
                    )
                    .where(filter=FieldFilter("active", "==", True))
                )
                item = {
                    **product,
                    "missingQuantity": product["shortageQuantity"]
                    if shortages
                    else product["minimumStockQuantity"] - product["stockQuantity"],
                    "openJobs": [
                        {key: row.to_dict().get(key) for key in ("id", "number", "quantity")}
                        for row in jobs.limit(5).stream()
                    ],
                    "openJobCount": jobs.count().get()[0][0].value,
                }
                items.append(item)
            if shortages:
                end = sales.get().to_dict()
                if any(start[key] != end[key] for key in ("generation", "sequence")):
                    continue
            after = repo.workspace.get().to_dict()
            if all(before[key] == after[key] for key in ("generation", "sequence")):
                return {"items": items, "total": total, **repo.meta()}
        raise Problem("Stock changed while loading. Refresh and retry.", 409, "read_changed")

    def download(shortages):
        from .parts_pdf import MAX_REPORT_ROWS, stock_pdf

        repo = get_repo()
        before = repo.workspace.get().to_dict()
        if shortages:
            sales = repo.client.collection("workspaces").document(repo.settings.firestore_workspace)
            start = sales.get().to_dict()
        if before.get("maintenance"):
            raise Problem("Storage maintenance is in progress. Please retry shortly.", 503, "maintenance")
        if any(before[key] != repo.control[key] for key in ("generation", "activeDataset")):
            raise Problem("The workspace changed. Refresh and download again.", 409, "report_changed")
        result = report(shortages, 0, MAX_REPORT_ROWS, repo=repo, max_rows=MAX_REPORT_ROWS)
        content = stock_pdf(result["items"], shortages=shortages)
        after = repo.workspace.get().to_dict()
        snapshots = [(before, after)]
        if shortages:
            snapshots.append((start, sales.get().to_dict()))
        if any(
            new.get("maintenance") or old[key] != new[key]
            for old, new in snapshots for key in ("generation", "sequence", "activeDataset")
        ):
            raise Problem("Stock changed while preparing the PDF. Download again.", 409, "report_changed")
        filename = "order-in-hand-shortage.pdf" if shortages else "low-stock.pdf"
        return Response(content, media_type="application/pdf", headers={
            "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store",
        })

    @router.get("/low-stock/pdf")
    def low_stock_pdf():
        return download(False)

    @router.get("/order-shortages/pdf")
    def order_shortages_pdf():
        return download(True)

    @router.get("/low-stock")
    def low_stock(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
        return report(False, offset, limit)

    @router.get("/order-shortages")
    def shortages(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
        return report(True, offset, limit)

    @router.get("/products/{product_id}/demand")
    def demand(
        product_id: Identifier,
        offset: int = Query(0, ge=0),
        limit: int = Query(50, ge=1, le=100),
    ):
        for _ in range(3):
            repo = get_repo()
            repo.read("products", product_id)
            sales = repo.client.collection("workspaces").document(repo.settings.firestore_workspace)
            before = sales.get().to_dict()
            stock_before = repo.workspace.get().to_dict()
            if stock_before["generation"] != repo.control["generation"]:
                continue
            namespace = sales.collection("datasets").document(before["activeDataset"])
            lines, records = order_demand(repo, namespace)
            sources = lines[product_id][offset:offset + limit]
            account_ids = {records[source["recordId"]] for source in sources}
            accounts = {
                row.id: row.to_dict() for row in repo.client.get_all(
                    [namespace.collection("entities").document(key) for key in account_ids],
                    field_paths=["name", "kind"],
                ) if row.exists
            } if account_ids else {}
            total = len(lines[product_id])
            after = sales.get().to_dict()
            stock_after = repo.workspace.get().to_dict()
            if any(
                old[key] != new[key]
                for old, new in ((before, after), (stock_before, stock_after))
                for key in ("generation", "sequence")
            ):
                continue
            items = []
            for source in sources:
                account = accounts.get(records[source["recordId"]], {})
                if account.get("kind") != "account" or not account.get("name"):
                    raise Problem(
                        "A contributing sale or company is unavailable. Refresh the sales record.",
                        409, "reference_changed",
                    )
                items.append({**source, "companyName": account["name"]})
            return {"items": items, "total": total, **repo.meta()}
        raise Problem("Sales changed while loading. Refresh and retry.", 409, "read_changed")

    @router.get("/products/{product_id}/movements")
    def movements(
        product_id: Identifier,
        offset: int = Query(0, ge=0),
        limit: int = Query(20, ge=1, le=100),
    ):
        repo = get_repo()
        repo.read("products", product_id)
        query = (
            repo.collection("stockMovements")
            .where(
                filter=FieldFilter("productId", "==", product_id),
            )
            .order_by("productVersion", direction="DESCENDING")
            .order_by("__name__", direction="DESCENDING")
        )
        items = [row.to_dict() for row in query.offset(offset).limit(limit).stream()]
        sales = repo.client.collection("workspaces").document(repo.settings.firestore_workspace)
        control = sales.get().to_dict()
        for item in items:
            if item["source"] == "sale":
                ref = (
                    sales.collection("datasets")
                    .document(control["activeDataset"])
                    .collection(
                        "entities",
                    )
                    .document(item["sourceId"])
                )
                item["sourceAvailable"] = ref.get().exists
            elif item["source"] == "manufacturing":
                item["sourceAvailable"] = repo.ref("manufacturingRecords", item["sourceId"]).get().exists
        return {
            "items": items,
            "total": query.count().get()[0][0].value,
            **repo.meta(),
        }

    return router
