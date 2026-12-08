"""The ruleset: every rule threshold and recommendation text, read from
engine/rules/v1.yaml (or DFVE_RULESET_FILE). Loaded once per process.

version() is "<ruleset_version>+<first 8 hex of sha256 of the file bytes>", so
any edit to the file gives every new finding, recommendation, report and score
a new stamp, and old outputs keep the stamp they were made with."""
from __future__ import annotations

import hashlib
import os
import threading
from pathlib import Path

import yaml

DEFAULT_FILE = Path(__file__).resolve().parent.parent / "rules" / "v1.yaml"
_lock = threading.Lock()
_cache: dict = {}


class RulesetError(RuntimeError):
    pass


def path() -> Path:
    return Path(os.environ.get("DFVE_RULESET_FILE") or DEFAULT_FILE)


def parse(raw: bytes) -> dict:
    """Parse ruleset bytes and stamp the version. Raises RulesetError on a bad file."""
    try:
        data = yaml.safe_load(raw)
    except yaml.YAMLError as e:
        raise RulesetError(f"The ruleset file is not valid YAML: {e}") from e
    if not isinstance(data, dict) or not data.get("ruleset_version"):
        raise RulesetError("The ruleset file has no top level ruleset_version.")
    for sec in ("crawl", "signals"):
        if not isinstance(data.get(sec), dict) or not isinstance(data[sec].get("rules"), dict):
            raise RulesetError(f"The ruleset file has no {sec}.rules section.")
    data["families"] = data.get("families") or {}
    data["content_hash"] = hashlib.sha256(raw).hexdigest()[:8]
    data["version"] = f"{data['ruleset_version']}+{data['content_hash']}"
    return data


def load(force: bool = False) -> dict:
    p = path()
    with _lock:
        if force or _cache.get("path") != str(p):
            _cache.update(path=str(p), data=parse(p.read_bytes()))
        return _cache["data"]


def version() -> str:
    return load()["version"]


def section(name: str) -> dict:
    """A top level section ("crawl", "signals") or a family section ("families.<name>")."""
    data = load()
    if name.startswith("families."):
        return (data.get("families") or {}).get(name.split(".", 1)[1]) or {}
    return data.get(name) or {}


def fmt(template: str | None, **values) -> str:
    """Fill a copy template. A missing field raises (a template and its code must agree)."""
    return (template or "").format(**values)
