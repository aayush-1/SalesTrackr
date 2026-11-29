from fastapi import APIRouter, Query, Request

from .domain import EngineerData, Identifier, Problem, Write
from .service_records import check_id, projected_page, require_services


def engineer_router(repo, settings, mutate):
    router = APIRouter(prefix="/api/engineers")

    @router.get("")
    def listing(
        search: str = "", engineerType: str = "", active: str = "true",
        offset: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=200),
    ):
        with repo.lock:
            require_services(repo, settings)
            if active not in ("all", "true", "false") or engineerType not in (
                "", "mechanical", "electrical", "both",
            ):
                raise Problem("Choose a valid engineer type and activity filter.")

            def matches(row):
                data = row["directoryData"]
                return ((not engineerType or data["engineerType"] == engineerType)
                        and (active == "all" or data["active"] == (active == "true"))
                        and search.strip().casefold() in " ".join(
                            data[key] for key in ("name", "phone", "email")
                        ).casefold())

            rows, total = projected_page(repo, "engineer", "nameSort", matches, offset, limit,
                                         direction="ASCENDING")
            return {"items": [repo._revision(row["heads"][0]) for row in rows],
                    "total": total, **repo.metadata()}

    @router.post("")
    def create(body: Write[EngineerData], request: Request):
        require_services(repo, settings)
        return mutate("engineer", body, "create_engineer", request, lambda _: body.data, create=True)

    @router.patch("/{entity_id}")
    def edit(entity_id: Identifier, body: Write[EngineerData], request: Request):
        require_services(repo, settings)
        check_id(entity_id, body)
        return mutate("engineer", body, "edit_engineer", request, lambda _: body.data)

    return router
