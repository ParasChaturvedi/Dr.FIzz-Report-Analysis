"""Business profile (spec: business_profiles). People edit it in the DoctorFizz app; every save is a new version
in ve_business_profiles. The engine only reads the latest version. Nothing here is guessed: an empty field stays empty."""
from __future__ import annotations

from pymongo import DESCENDING

from .db import col


def latest(site_id: str) -> dict | None:
    return col("ve_business_profiles").find_one({"site_id": site_id}, sort=[("version", DESCENDING)])


def names(p: dict | None) -> list[str]:
    """Brand name, legal name and old names, as typed by a person."""
    if not p:
        return []
    out = [p.get("brand_name"), p.get("legal_name"), *(p.get("old_names") or [])]
    return [s.strip() for s in out if isinstance(s, str) and len(s.strip()) >= 3]


def locations(p: dict | None) -> list[dict]:
    """[{country, cities[]}] in the order the person put them; the first is the main market."""
    return [l for l in (p or {}).get("locations") or [] if isinstance(l, dict) and l.get("country")]


def main_country(p: dict | None) -> str | None:
    locs = locations(p)
    return locs[0]["country"] if locs else None


def language(p: dict | None) -> str | None:
    lc = ((p or {}).get("language_code") or "").strip().lower()
    return lc or None


def services(p: dict | None) -> list[str]:
    return [s.strip() for s in (p or {}).get("services") or [] if isinstance(s, str) and s.strip()]


def competitors(p: dict | None) -> list[dict]:
    return [c for c in (p or {}).get("competitors") or [] if isinstance(c, dict) and (c.get("name") or c.get("domain"))]
