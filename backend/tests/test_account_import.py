import base64
import csv
import io
import json

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from openpyxl.comments import Comment

from backend.app.account_import import MAX_ROWS
from backend.app.config import Settings
from backend.app.main import create_app
from backend.tests.test_sales import HEADERS, write


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(Settings("demo", tmp_path, "", "", "", "", False))) as client:
        yield client


def preview(client, content, filename="accounts.csv"):
    return client.post(
        "/api/accounts/import/preview",
        headers=HEADERS,
        json={
            "filename": filename,
            "contentBase64": base64.b64encode(content).decode(),
        },
    )


def excel(book):
    output = io.BytesIO()
    book.save(output)
    return output.getvalue()


@pytest.mark.parametrize("ext", ["json", "csv", "xlsx"])
def test_catalog_round_trip_and_invalid_countries_in_mixed_upload(client, ext):
    countries = client.get("/api/accounts/countries").json()["countries"]
    invalid = ["Atlantis", "Japna", "Indai", "India!", "U$S", "Canada123", "N/A"]
    rows = [{"name": f"Company {i}", "country": value} for i, value in enumerate(countries + invalid)]
    if ext == "json":
        content = json.dumps(rows).encode()
    elif ext == "csv":
        buffer = io.StringIO()
        writer = csv.DictWriter(buffer, fieldnames=["name", "country"])
        writer.writeheader()
        writer.writerows(rows)
        content = buffer.getvalue().encode()
    else:
        book = Workbook()
        book.active.append(["Company", "Country"])
        for row in rows:
            book.active.append([row["name"], row["country"]])
        content = excel(book)
    result = preview(client, content, f"catalog.{ext}").json()
    assert result["counts"] == {"ready": len(countries), "duplicate": 0, "invalid": len(invalid)}
    assert [r["data"]["country"] for r in result["rows"] if r["data"]] == countries
    assert all("country from the list" in r["message"] for r in result["rows"][-len(invalid):])
    assert client.get("/api/accounts").json()["total"] == 0


def test_csv_preview_preserves_international_details_and_skips_duplicate_names(client):
    response, _ = write(client, "account", {"name": "Existing Print", "country": "India"})
    assert response.status_code == 200
    result = preview(
        client,
        (
            "\ufeffCompany,Country,Location,Category,Komori machine(s),Email,Phone,Website\r\n"
            '日本印刷,Japan,"Tokyo, Japan",Historical,Lithrone 40,hello@example.com,+81 123,https://example.com\r\n'
            "Existing-Print,Japan,,,,,,\r\n"
            "日本 印刷,Japan,,,,,,\r\n"
        ).encode(),
    )
    assert result.status_code == 200, result.text
    body = result.json()
    assert body["counts"] == {"ready": 1, "duplicate": 2, "invalid": 0}
    data = body["rows"][0]["data"]
    assert data["name"] == "日本印刷" and data["country"] == "Japan" and data["address"] == "Tokyo, Japan"
    for detail in (
        "Category: Historical",
        "Lithrone 40",
        "hello@example.com",
        "+81 123",
        "https://example.com",
    ):
        assert detail in data["notes"]
    assert client.get("/api/accounts").json()["total"] == 1


def test_contact_fields_are_validated_before_creating_accounts(client):
    rows = [
        {"name": "Missing contact", "contactName": " ", "phone": ""},
        {"name": "Bad email", "email": "not an address"},
        {"name": "Bad type", "phone": 123},
        {"name": "Long phone", "phone": "1" * 81},
        {"name": "Fallback", "email": "office@example.org"},
    ]
    body = preview(client, json.dumps(rows).encode(), "accounts.json").json()
    assert body["counts"] == {"ready": 2, "duplicate": 0, "invalid": 3}
    assert body["rows"][0]["contact"] is None
    assert body["rows"][-1]["contact"]["name"] == "Fallback"
    assert "email" not in body["rows"][-1]["data"]
    assert client.get("/api/accounts").json()["total"] == 0


def test_spreadsheet_keeps_secondary_contact_details_in_notes(client):
    row = preview(client, b'Company,Email,Phone\nPrint,"a@example.org; b@example.org","0123; 0456"').json()
    first = row["rows"][0]
    assert first["contact"]["phone"] == "0123" and first["contact"]["email"] == "a@example.org"
    assert "b@example.org" in first["data"]["notes"] and "0456" in first["data"]["notes"]


def test_excel_reads_country_tabs_and_preserves_machine_links_and_evidence(client):
    book = Workbook()
    for sheet, company, country in (
        (book.active, "Japan Print", "Japan"),
        (book.create_sheet(), "Taiwan Print", "Taiwan"),
    ):
        sheet.title = country
        sheet.append(["Company", "Country", "Komori machine(s)"])
        sheet.append([company, country, "Komori GL-440"])
        sheet["C2"].hyperlink = "https://example.com/equipment"
        sheet["C2"].comment = Comment(
            "2024: installed Komori GL-440; current ownership not audited.", "Source"
        )
    result = preview(client, excel(book), "country-wise.xlsx")
    assert result.status_code == 200, result.text
    body = result.json()
    assert body["counts"] == {"ready": 2, "duplicate": 0, "invalid": 0}
    assert [row["sheet"] for row in body["rows"]] == ["Japan", "Taiwan"]
    for row in body["rows"]:
        assert row["data"]["country"] == row["sheet"]
        assert "https://example.com/equipment" in row["data"]["notes"]
        assert "current ownership not audited" in row["data"]["notes"]
    assert client.get("/api/accounts").json()["total"] == 0


def test_missing_countries_remain_blank_and_validation_errors_are_reported(client):
    result = preview(client, b"Company,City\nNo country,Tokyo\n,Missing company\nLong city," + b"x" * 201)
    assert result.status_code == 200
    body = result.json()
    assert body["counts"] == {"ready": 1, "duplicate": 0, "invalid": 2}
    assert body["rows"][0]["data"]["country"] == ""
    assert body["rows"][1]["data"] is None
    response, _ = write(client, "account", body["rows"][0]["data"])
    assert response.status_code == 200
    assert response.json()["revision"]["data"]["country"] == ""


def test_formulas_are_not_imported_as_company_data(client):
    book = Workbook()
    book.active.append(["Company", "Country"])
    book.active.append(['="Calculated company"', "Japan"])
    result = preview(client, excel(book), "formulas.xlsx")
    assert result.status_code == 200
    assert result.json()["counts"]["invalid"] == 1
    assert "plain values" in result.json()["rows"][0]["message"]


@pytest.mark.parametrize("filename", ["countries.csv", "countries.xlsx"])
def test_import_validates_countries_and_standardises_supported_aliases(client, filename):
    rows = [
        ["Company", "Country"], ["US operator", "USA"], ["Pakistan operator", "Pakistan"],
        ["Unknown country", "Pak"], ["Misspelled country", "Japna"], ["Missing country", ""],
        ["Myanmar operator", "Myanmar"], ["Myanmar alternative", "Myanmar (Burma)"],
    ]
    if filename.endswith(".xlsx"):
        book = Workbook()
        for row in rows:
            book.active.append(row)
        content = excel(book)
    else:
        content = ("\n".join(",".join(row) for row in rows) + "\n").encode()
    result = preview(client, content, filename)
    assert result.status_code == 200, result.text
    body = result.json()
    assert body["counts"] == {"ready": 5, "duplicate": 0, "invalid": 2}
    assert body["rows"][0]["data"]["country"] == "United States"
    assert body["rows"][1]["data"]["country"] == "Pakistan"
    assert body["rows"][4]["data"]["country"] == ""
    assert body["rows"][5]["data"]["country"] == body["rows"][6]["data"]["country"] == "Myanmar"
    for row in body["rows"][2:4]:
        assert row["data"] is None and "country from the list" in row["message"]
    assert client.get("/api/accounts").json()["total"] == 0


@pytest.mark.parametrize(
    "content,filename",
    [
        (b"bad workbook", "accounts.xlsx"),
        (b"Company\nDemo", "accounts.xls"),
        (b"City,Country\nTokyo,Japan", "accounts.csv"),
        (b"Company,Company name\nA,B", "accounts.csv"),
        (b"Company\n", "accounts.csv"),
        (b"Company\n\xff", "accounts.csv"),
    ],
)
def test_bad_files_and_headers_are_rejected_without_writes(client, content, filename):
    result = preview(client, content, filename)
    assert result.status_code == 422, result.text
    assert client.get("/api/accounts").json()["total"] == 0


def test_realistic_large_csv_passes_the_route_specific_request_limit(client):
    content = (
        "Company,Notes\n" + "\n".join(f"Company {index},{'x' * 2000}" for index in range(100))
    ).encode()
    assert len(content) > 128_000
    result = preview(client, content)
    assert result.status_code == 200, result.text
    assert result.json()["counts"]["ready"] == 100


def test_import_row_limit_and_request_protection(client):
    result = preview(client, ("Company\n" + "\n".join(f"Company {i}" for i in range(MAX_ROWS + 1))).encode())
    assert result.status_code == 413
    unprotected = client.post(
        "/api/accounts/import/preview",
        json={
            "filename": "accounts.csv",
            "contentBase64": base64.b64encode(b"Company\nDemo").decode(),
        },
    )
    assert unprotected.status_code == 403


@pytest.mark.parametrize("content", ["!!!!", "日"])
def test_invalid_base64_returns_a_file_error(client, content):
    result = client.post(
        "/api/accounts/import/preview",
        headers=HEADERS,
        json={
            "filename": "accounts.csv",
            "contentBase64": content,
        },
    )
    assert result.status_code == 422
    assert result.json()["error"]["code"] == "import_file"


def test_json_preview_shares_country_validation_duplicates_and_missing_country_rules(client):
    created, _ = write(client, "account", {"name": "Existing Print", "country": "India"})
    assert created.status_code == 200
    data = {"name": "日本印刷", "country": "PK", "state": "Punjab", "city": "Lahore",
            "address": "Unit 1\nIndustrial Road", "taxReference": "00123", "notes": "Unicode 日本\nNotes"}
    accounts = [data, {"name": "Existing-Print"}, data, {"name": "Country omitted"},
                {"name": "Wrong country", "country": "Pak"},
                {"name": "Extra field", "website": "example.com"},
                {"name": "Wrong type", "city": 123}, None]
    result = preview(client, ("\ufeff" + json.dumps(accounts, ensure_ascii=False)).encode(), "accounts.json")
    assert result.status_code == 200, result.text
    body = result.json()
    assert body["counts"] == {"ready": 2, "duplicate": 2, "invalid": 4}
    assert body["rows"][0]["data"] == {**data, "country": "Pakistan"}
    assert body["rows"][3]["data"]["country"] == ""
    assert all(row["sheet"] == "JSON" for row in body["rows"])
    assert "country from the list" in body["rows"][4]["message"]
    assert "website" in body["rows"][5]["message"]
    assert "city" in body["rows"][6]["message"]
    assert "must be an object" in body["rows"][7]["message"]
    assert client.get("/api/accounts").json()["total"] == 1


@pytest.mark.parametrize("content", [
    b"{", b'{"name":"Company"}', b"[]", b'[{"name":"First","name":"Second"}]',
    b'[{"name":"Company","notes":NaN}]', b'[{"name":"\xff"}]',
    ("[" * 20000 + "]" * 20000).encode(),
], ids=["malformed", "object-root", "empty", "repeated-property", "constant", "encoding", "too-deep"])
def test_invalid_json_returns_file_errors_without_writes(client, content):
    result = preview(client, content, "accounts.json")
    assert result.status_code == 422, result.text
    assert client.get("/api/accounts").json()["total"] == 0


def test_json_limits_account_count_and_object_properties(client):
    result = preview(client, json.dumps([{"name": "Example"}] * (MAX_ROWS + 1)).encode(), "accounts.json")
    assert result.status_code == 413
    account = {"name": "Many fields", **{f"extra{i}": "x" for i in range(51)}}
    result = preview(client, json.dumps([account]).encode(), "accounts.json")
    assert result.status_code == 200
    assert result.json()["counts"] == {"ready": 0, "duplicate": 0, "invalid": 1}
    assert "at most 50 properties" in result.json()["rows"][0]["message"]
    assert client.get("/api/accounts").json()["total"] == 0
