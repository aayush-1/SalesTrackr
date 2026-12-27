import json
import re
from pathlib import Path
from unicodedata import combining, normalize

_catalog = json.loads(Path(__file__).with_name("country_names.json").read_text(encoding="utf-8"))
COUNTRIES = tuple(country["name"] for country in _catalog["countries"])


def country_key(value):
    return "".join(char for char in normalize("NFKD", value).casefold() if char.isalnum())


_by_code = {country["code"]: country["name"] for country in _catalog["countries"]}
_lookup = {country_key(name): name for name in COUNTRIES}
_lookup.update({country_key(code): name for code, name in _by_code.items()})
_lookup.update({country_key(alias): _by_code[code] for alias, code in _catalog["aliases"].items()})


def _input_key(value):
    # Keep punctuation and word boundaries: e.g. N/A must not become Namibia (NA).
    text = "".join(c for c in normalize("NFKD", value).casefold() if not combining(c))
    text = " ".join(text.replace("’", "'").split())
    if re.fullmatch(r"(?:[a-z]\.){1,2}[a-z]\.?", text):
        return text.replace(".", "")
    return text


_inputs = {
    _input_key(value): _lookup[country_key(value)]
    for value in (*COUNTRIES, *_by_code, *_catalog["aliases"])
}

COUNTRY_CATALOG = {
    "countries": COUNTRIES,
    "names": _lookup,
    "mapCountries": {
        **{code.lower(): name for code, name in _by_code.items()},
        **{identifier: _by_code[code] for identifier, code in _catalog["mapAliases"].items()},
    },
    "mapMarkers": [
        {"id": marker["code"].lower(), "name": _by_code[marker["code"]],
         "x": marker["x"], "y": marker["y"]}
        for marker in _catalog["mapMarkers"]
    ],
}


def country_name(value):
    if not value.strip():
        return ""
    name = _inputs.get(_input_key(value))
    if name is None:
        raise ValueError("Select a country from the list; unrecognised country names are not accepted.")
    return name
