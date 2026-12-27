"""Read-only file previews; accounts are saved through the normal write API."""

import base64
import binascii
import csv
import io
import json
import re
from dataclasses import dataclass
from unicodedata import normalize
from zipfile import BadZipFile, ZipFile

from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException
from pydantic import Field, ValidationError

from .domain import AccountInput, ContactFields, Model, Problem
from .queries import account_name_key

MAX_FILE = 5 * 1024 * 1024
MAX_REQUEST = 7 * 1024 * 1024
MAX_ROWS = 2000
ALIASES = {
    "company": "name",
    "companyname": "name",
    "name": "name",
    "account": "name",
    "accountname": "name",
    "address": "address",
    "location": "address",
    "locationaddress": "address",
    "city": "city",
    "state": "state",
    "province": "state",
    "country": "country",
    "gst": "taxReference",
    "gsttaxreference": "taxReference",
    "taxreference": "taxReference",
    "notes": "notes",
    "accountnotes": "notes",
    "contactname": "contactName",
    "contactperson": "contactName",
    "email": "email",
    "contactemail": "email",
    "emailid": "email",
    "phone": "phone",
    "contactphone": "phone",
    "phonenumber": "phone",
    "businessphone": "phone",
    "mobile": "phone",
    "designation": "designation",
}
CONTACT_FIELDS = ("contactName", "email", "phone", "designation")


class ImportUpload(Model):
    filename: str = Field(min_length=1, max_length=200)
    contentBase64: str = Field(max_length=4 * ((MAX_FILE + 2) // 3))


@dataclass
class Cell:
    text: str
    link: str = ""
    note: str = ""
    formula: bool = False


def field_name(value):
    return ALIASES.get(re.sub(r"[^a-z0-9]", "", normalize("NFKC", value).casefold()))


def spreadsheet_rows(content, filename):
    if filename.casefold().endswith(".csv"):
        try:
            encoding = "utf-16" if content.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
            text = content.decode(encoding)
            try:
                dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t")
            except csv.Error:
                dialect = csv.excel
            reader = csv.reader(io.StringIO(text, newline=""), dialect, strict=True)
            for values in reader:
                yield "CSV", reader.line_num, [Cell(value) for value in values]
        except (UnicodeError, csv.Error):
            raise Problem("Save a valid CSV using UTF-8 encoding and retry.", 422, "import_file") from None
        return
    if not filename.casefold().endswith(".xlsx"):
        raise Problem("Choose a JSON, Excel .xlsx or CSV file.", 422, "import_file")
    book = None
    try:
        with ZipFile(io.BytesIO(content)) as archive:
            entries = archive.infolist()
            if len(entries) > 5000 or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024:
                raise Problem("The expanded Excel workbook is too large.", 413, "import_size")
        book = load_workbook(io.BytesIO(content), keep_links=False)
        if len(book.worksheets) > 100:
            raise Problem("Upload a workbook with at most 100 sheets.", 413, "import_size")
        for sheet in book.worksheets:
            if sheet.max_column > 50 or sheet.max_row > MAX_ROWS + 1:
                raise Problem(
                    "Each sheet supports at most 50 columns and 2,000 account rows.", 413, "import_size"
                )
            for row in sheet.iter_rows():
                yield (
                    sheet.title,
                    row[0].row,
                    [
                        Cell(
                            "" if cell.value is None else str(cell.value),
                            cell.hyperlink.target if cell.hyperlink and cell.hyperlink.target else "",
                            cell.comment.text if cell.comment else "",
                            cell.data_type == "f",
                        )
                        for cell in row
                    ],
                )
    except (
        BadZipFile,
        InvalidFileException,
        ValueError,
        KeyError,
        TypeError,
        OSError,
        SyntaxError,
        RuntimeError,
    ):
        raise Problem(
            "The Excel file could not be read. Save it as .xlsx and retry.", 422, "import_file"
        ) from None
    finally:
        if book is not None:
            book.close()


def import_contact(data, company):
    fields = {key: data[key] for key in CONTACT_FIELDS if key in data}
    if not all(isinstance(value, str) for value in fields.values()):
        raise ValueError("Contact fields must be text.")
    if not any(value.strip() for value in fields.values()):
        return None
    fields["name"] = fields.pop("contactName", "").strip() or company
    contact = ContactFields(**fields)
    if contact.email and not re.fullmatch(r"[^@\s,;]+@[^@\s,;]+", contact.email):
        raise ValueError("Email: use one email address for the contact.")
    return contact.model_dump()


def preview_row(data, seen, sheet, number, issue=""):
    name = data.get("name", "")
    row = {
        "sheet": sheet, "row": number, "name": name[:200] if isinstance(name, str) else "",
        "data": None, "status": "invalid", "message": "",
    }
    try:
        if issue:
            raise ValueError(issue)
        validated = AccountInput(**{k: v for k, v in data.items() if k not in CONTACT_FIELDS}).model_dump()
        row["contact"] = import_contact(data, validated["name"])
        row["data"], row["name"] = validated, validated["name"]
        key = account_name_key(validated["name"])
        if key in seen:
            row.update(
                status="duplicate",
                message="Same company name already exists or repeats in this file; skipped.",
            )
        else:
            seen.add(key)
            row.update(status="ready", message="New account")
    except ValidationError as error:
        row["message"] = "; ".join(
            f"{'.'.join(map(str, item['loc']))}: {item['msg']}"
            for item in error.errors(include_input=False)
        )
    except ValueError as error:
        row["message"] = str(error)
    return row


def spreadsheet_preview(content, filename, seen):
    headers, rows = {}, []
    for sheet, number, cells in spreadsheet_rows(content, filename):
        if not any(cell.text.strip() or cell.note or cell.link for cell in cells):
            continue
        if sheet not in headers:
            names = [cell.text.strip() for cell in cells]
            fields = [field_name(name) for name in names]
            mapped = [field for field in fields if field]
            if "name" not in fields or len(mapped) != len(set(mapped)) or any(cell.formula for cell in cells):
                raise Problem(
                    f"Sheet {sheet}: use a Company or Company name header and no repeated account columns.",
                    422,
                    "import_headers",
                )
            if len(names) > 50:
                raise Problem("Use at most 50 columns.", 413, "import_size")
            headers[sheet] = names, fields
            continue
        if len(rows) >= MAX_ROWS:
            raise Problem("Upload at most 2,000 accounts across all sheets.", 413, "import_size")
        names, fields = headers[sheet]
        data = {
            field: "" for field in ("name", "address", "city", "state", "country", "taxReference", "notes")
        }
        notes = []
        for index, cell in enumerate(cells):
            label = names[index] if index < len(names) and names[index] else f"Column {index + 1}"
            field = fields[index] if index < len(fields) else None
            if field:
                data[field] = cell.text
                if field in CONTACT_FIELDS and cell.text.strip():
                    notes.append(f"{label}: {cell.text}")
                    if field in ("email", "phone"):
                        data[field] = cell.text.split(";")[0]
            elif cell.text.strip():
                notes.append(f"{label}: {cell.text}")
            if cell.link and cell.link != cell.text:
                notes.append(f"{label} link: {cell.link}")
            if cell.note:
                notes.append(f"{label} evidence:\n{cell.note}")
        data["notes"] = "\n\n".join(part for part in [data["notes"], *notes] if part)
        issue = "Replace formula cells with plain values before uploading." if any(
            cell.formula for cell in cells
        ) else ""
        rows.append(preview_row(data, seen, sheet, number, issue))
    return rows


def json_preview(content, seen):
    def unique_object(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("JSON properties must not repeat.")
        return value

    def invalid_constant(_value):
        raise ValueError("Use standard JSON values.")

    try:
        accounts = json.loads(
            content.decode("utf-8-sig"), object_pairs_hook=unique_object, parse_constant=invalid_constant,
        )
    except (UnicodeError, ValueError, RecursionError):
        raise Problem(
            "Use valid UTF-8 JSON with an array of account objects and no repeated properties.",
            422, "import_file",
        ) from None
    if not isinstance(accounts, list):
        raise Problem("JSON must contain an array of account objects.", 422, "import_file")
    if len(accounts) > MAX_ROWS:
        raise Problem("Upload at most 2,000 accounts.", 413, "import_size")
    rows = []
    for number, account in enumerate(accounts, 1):
        issue = ""
        if not isinstance(account, dict):
            account, issue = {}, "Each JSON account must be an object."
        elif len(account) > 50:
            issue = "Use only Account fields, with at most 50 properties per object."
        rows.append(preview_row(account, seen, "JSON", number, issue))
    return rows


def preview_upload(body, existing_names):
    try:
        content = base64.b64decode(body.contentBase64, validate=True)
    except (binascii.Error, ValueError):
        raise Problem("The uploaded file is invalid. Select it again.", 422, "import_file") from None
    if not content or len(content) > MAX_FILE:
        raise Problem("Choose a non-empty file no larger than 5 MB.", 413, "import_size")
    seen = set(existing_names)
    rows = json_preview(content, seen) if body.filename.casefold().endswith(".json") else spreadsheet_preview(
        content, body.filename, seen,
    )
    if not rows:
        raise Problem(
            "No accounts found. Add JSON account objects or spreadsheet rows below the headers.",
            422, "import_empty",
        )
    return {
        "rows": rows,
        "counts": {
            status: sum(row["status"] == status for row in rows)
            for status in ("ready", "duplicate", "invalid")
        },
    }
