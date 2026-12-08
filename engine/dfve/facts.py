"""Versioned facts table (TODO 5.3): known rates per country, each version with the
official page it was read from and the date it applies from.

Seed files: engine/rules/facts/<cc>.yaml. They are loaded into the ve_facts
collection ({country, key, value, source_url, version, valid_from, ...}) with:

    .venv/bin/python -m dfve.facts seed

Seeding is an idempotent upsert on (country, key, version). The freshness family
only reads the table; it flags a page for human review and never edits a number.
When ve_facts has no rows for a country yet, the seed file is read instead and
the family says so in its notes."""
from __future__ import annotations

import sys
from datetime import date, datetime, timezone
from pathlib import Path

import yaml

FACTS_DIR = Path(__file__).resolve().parent.parent / "rules" / "facts"
COLLECTION = "ve_facts"


def _dt(v) -> datetime:
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    if isinstance(v, date):
        return datetime(v.year, v.month, v.day, tzinfo=timezone.utc)
    return datetime.fromisoformat(str(v)).replace(tzinfo=timezone.utc)


def load_files(folder: Path | None = None) -> dict:
    """{cc: parsed seed file} for every <cc>.yaml in the facts folder."""
    out = {}
    for f in sorted((folder or FACTS_DIR).glob("*.yaml")):
        data = yaml.safe_load(f.read_bytes()) or {}
        cc = str(data.get("country") or f.stem).lower()
        data["_file"] = f.name
        out[cc] = data
    return out


def docs_from_file(data: dict) -> list[dict]:
    """One ve_facts doc per fact version in a parsed seed file."""
    cc = str(data.get("country")).lower()
    docs = []
    for key, fact in (data.get("facts") or {}).items():
        for v in fact.get("versions") or []:
            if v.get("value") is None or not v.get("source_url") or not v.get("valid_from"):
                raise ValueError(f"fact {cc}.{key} version {v.get('version')} needs value, source_url and valid_from")
            docs.append({"country": cc, "key": key, "value": v["value"], "forms": dict(v.get("forms") or {}), "unit": fact.get("unit"),
                         "label": fact.get("label") or key, "phrases": [str(p).lower() for p in fact.get("phrases") or []],
                         "source_url": v["source_url"], "version": int(v["version"]), "valid_from": _dt(v["valid_from"]),
                         "note": v.get("note"), "seed_file": data.get("_file")})
    return docs


def country_code(name: str | None, files: dict | None = None) -> str | None:
    """The seed country code for a profile country name ("United Kingdom" -> "gb"), or None."""
    if not name:
        return None
    n = str(name).strip().lower()
    for cc, data in (files if files is not None else load_files()).items():
        if n == cc or n in {str(x).strip().lower() for x in data.get("country_names") or []}:
            return cc
    return None


def seed(folder: Path | None = None) -> dict:
    """Upsert every seed file into ve_facts. Returns {cc: number of versions}."""
    from pymongo import ASCENDING
    from .db import col
    c = col(COLLECTION)
    c.create_index([("country", ASCENDING), ("key", ASCENDING), ("version", ASCENDING)], unique=True)
    out = {}
    for cc, data in load_files(folder).items():
        docs = docs_from_file(data)
        for d in docs:
            c.update_one({"country": d["country"], "key": d["key"], "version": d["version"]},
                         {"$set": {**d, "seeded_at": datetime.now(timezone.utc)}}, upsert=True)
        out[cc] = len(docs)
    return out


def for_country(cc: str, folder: Path | None = None) -> tuple[list[dict], str]:
    """(fact version docs for a country, where they came from: "ve_facts" | "seed file" | "none")."""
    from .db import col
    rows = list(col(COLLECTION).find({"country": cc}))
    if rows:
        return rows, "ve_facts"
    data = load_files(folder).get(cc)
    return (docs_from_file(data), "seed file") if data else ([], "none")


def timeline(rows: list[dict], now: datetime) -> dict:
    """{key: {"current": doc | None, "superseded": [docs older than current], "label", "phrases", "unit"}}.
    Versions that apply from a later date than now are ignored until that date."""
    by_key = {}
    for r in rows:
        by_key.setdefault(r["key"], []).append(r)
    out = {}
    for key, vs in by_key.items():
        live = sorted((v for v in vs if _dt(v["valid_from"]) <= now), key=lambda v: (_dt(v["valid_from"]), v["version"]))
        if not live:
            continue
        cur = live[-1]
        out[key] = {"current": cur, "superseded": live[:-1], "label": cur.get("label") or key, "phrases": cur.get("phrases") or [],
                    "unit": cur.get("unit")}
    return out


def values_of(doc: dict) -> set:
    """The value and every other form of one fact version, as floats."""
    vals = {float(doc["value"])}
    vals |= {float(x) for x in (doc.get("forms") or {}).values() if isinstance(x, (int, float))}
    return vals


if __name__ == "__main__":
    if sys.argv[1:] == ["seed"]:
        print(seed())
    else:
        print("usage: python -m dfve.facts seed")
