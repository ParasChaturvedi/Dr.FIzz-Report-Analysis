"""Rule families: plug-in rule modules that run inside the analyze job.

A family is a module dfve/families/<name>.py (name not starting with "_")
exposing evaluate(ctx) -> list of finding dicts. Modules are found on their
own; analyze.py needs no edit to add one. Each family's thresholds and copy
live in engine/rules/v1.yaml under families.<name>.

Contract for a family module:
  * evaluate(ctx) returns a list of findings built with make_finding() or
    finding_from_spec(), or a dict {"findings": [...], "checked": [rule_ids],
    "notes": [...]}. "checked" names the rules that really ran this time (for
    example only the rules whose data was present); only those rules can
    resolve open recommendations. Without "checked", every rule of the family
    counts as checked, so any open rec of it that did not fire again resolves.
  * Every rule_id must start with "<name>." (for example "serp_gap.missing_h2").
    Findings with any other rule_id are dropped with a note.
  * Raise Skip("reason") when the family cannot run (for example its data is
    missing and it has nothing useful to say). It then resolves nothing.
  * Real data only: a finding carries the measured values in evidence.metrics.
    When data is missing, raise no finding, or raise one that says what is
    missing (data_missing=[...]); never invent numbers.
  * Do not write to the database: the framework stores findings and turns them
    into recommendations through the same pipeline as the core rules
    (dedupe against open recs, resolve when gone, rec shape, suggested copy).

run_families() calls each evaluate() in try/except: a family that raises is
reported in the notes and never breaks the analysis.
"""
from __future__ import annotations

import importlib
import logging
import pkgutil
import re
import traceback
from datetime import datetime, timedelta, timezone

from .. import ruleset as _ruleset

log = logging.getLogger("dfve")

SEVERITY_PRIORITY = {"high": 1, "medium": 2, "low": 3}
PRIORITY_SEVERITY = {v: k for k, v in SEVERITY_PRIORITY.items()}
REC_OPTIONAL_FIELDS = ("query", "prompt_id", "competitor_source")
MAX_FINDINGS_PER_FAMILY = 300
_RANGE_DASH = re.compile(r"(?<=\d)\s*[\u2013\u2014]\s*(?=\d)")
_DASHES = re.compile(r"\s*[\u2013\u2014]\s*")
# Rule id prefixes of the core rules (rules.py, signals.py, target.py). A family
# module may not use one of these names, so family and core recs never mix.
RESERVED = {"site", "page", "title", "meta", "h1", "content", "canonical", "schema", "img", "links", "kw",
            "gsc", "ga4", "wp", "bing", "geo", "target"}


class Skip(Exception):
    """Raised by a family's evaluate() when it cannot run this time. The message is shown as a note."""


# ---------------- discovery ----------------

def discover() -> tuple[list[tuple[str, object]], list[str]]:
    """[(name, module)] for every family module in this package, sorted by name, plus import notes."""
    found, notes = [], []
    for info in sorted(pkgutil.iter_modules(__path__), key=lambda i: i.name):
        if info.name.startswith("_"):
            continue
        if info.name in RESERVED:
            notes.append(f"Rule family {info.name} was not loaded: that name is used by the core rules.")
            continue
        try:
            mod = importlib.import_module(f"{__name__}.{info.name}")
        except Exception as e:  # noqa: BLE001 - a broken family must not stop the others
            log.error("family %s failed to import: %s", info.name, traceback.format_exc())
            notes.append(f"Rule family {info.name} could not be loaded ({type(e).__name__}).")
            continue
        if callable(getattr(mod, "evaluate", None)):
            found.append((info.name, mod))
    return found, notes


# ---------------- context ----------------

def _norm(u: str) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0]).rstrip("/").lower()


def _ok_page(p: dict) -> bool:
    return p.get("status") == 200 and "word_count" in p and "html" in (p.get("content_type") or "html")


def _latest_snapshot(name: str, site_id: str, days: int = 8) -> dict | None:
    from ..db import col
    since = datetime.now(timezone.utc) - timedelta(days=days)
    return col(name).find_one({"site_id": site_id, "status": "ok", "created_at": {"$gte": since}}, sort=[("created_at", -1)])


def _latest_dfs(site_id: str) -> dict:
    """{kind: newest successful DataForSEO snapshot of that kind}."""
    from ..db import col
    out = {}
    for kind in col("ve_dfs_snapshots").distinct("kind", {"site_id": site_id, "status": "ok"}):
        snap = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "kind": kind}, sort=[("created_at", -1)])
        if snap:
            out[kind] = snap
    return out


def _latest_targets(site_id: str) -> tuple[list, object]:
    from ..db import col
    last = col("ve_targets").find_one({"site_id": site_id}, {"run_id": 1}, sort=[("created_at", -1)])
    if not last:
        return [], None
    # Sorted by _id (insertion order): MongoDB does not promise an order without a sort (PDF-16, repeat-run determinism).
    return list(col("ve_targets").find({"site_id": site_id, "run_id": last["run_id"]}).sort("_id", 1)), last["run_id"]


def _latest_runs(site_id: str, prompt_set_version) -> tuple[list, object]:
    """AI answer runs of the newest calendar month that has any (current prompt set when known),
    newest first, and that month's first day. AI runs are 3 per prompt per engine per month,
    so the month is the period every family reads."""
    from ..db import col
    from .. import llm_runs
    q = {"site_id": site_id, "week_start": {"$ne": None}}  # UI spot checks carry no week_start: never a measure
    if prompt_set_version is not None:
        q["prompt_set_version"] = prompt_set_version
    last = col("ve_platform_runs").find_one(q, {"month_start": 1, "week_start": 1, "captured_at": 1}, sort=[("captured_at", -1)])
    month = llm_runs.run_month(last) if last else None
    if month is None:
        return [], None
    # _id breaks ties between runs captured at the same time, so the order never depends on the storage engine (PDF-16).
    return list(col("ve_platform_runs").find({**q, **llm_runs.month_query(month)}).sort([("captured_at", -1), ("_id", 1)])), month


def _gtm_snapshot(site_id: str) -> dict | None:
    """Newest ok ve_gtm_snapshots doc of the container that is chosen now on the site's Google
    connection. None when no container is chosen (cleared, or Google disconnected), so a
    stopped or changed container never keeps old findings alive."""
    from ..db import col
    conn = col("ve_connections").find_one({"site_id": site_id, "provider": "google", "status": {"$in": ["choose_property", "connected"]}},
                                           {"gtm": 1}, sort=[("updated_at", -1)])
    cid = ((conn or {}).get("gtm") or {}).get("container_id")
    snap = _latest_snapshot("ve_gtm_snapshots", site_id) if cid else None
    return snap if snap and str(snap.get("container_id")) == str(cid) else None


CLARITY_DAYS = 28


def _clarity(site_id: str, now: datetime) -> dict | None:
    """Microsoft Clarity for the families: None when Clarity is not connected, else the project and
    the per URL daily rows (device "all") of the last CLARITY_DAYS days, as the app stored them."""
    from ..db import col
    conn = col("ve_connections").find_one({"site_id": site_id, "provider": "clarity", "status": "connected"},
                                           {"clarity_project_id": 1}, sort=[("updated_at", -1)])
    if not conn or not conn.get("clarity_project_id"):
        return None
    since = (now - timedelta(days=CLARITY_DAYS)).date().isoformat()
    rows = list(col("ve_clarity_daily").find({"site_id": site_id, "project_id": conn["clarity_project_id"], "device": "all", "date": {"$gte": since}},
                                             {"_id": 0, "raw_metric_names": 0, "pull_id": 0}).limit(60000))
    return {"project_id": conn["clarity_project_id"], "since": since, "days": CLARITY_DAYS, "rows": rows}


_UNSET = object()


def build_ctx(site: dict, crawl: dict, *, crawl_id=None, keywords=None, gsc=_UNSET, ga4=_UNSET, bing=_UNSET, inventory=None,
              profile=_UNSET, ruleset: dict | None = None, clarity=_UNSET, gtm=_UNSET) -> dict:
    """Everything a family may read. Values already loaded by analyze can be passed in;
    the rest is read from the database here. Missing data stays None or empty and is
    named in ctx["missing"]; nothing is filled in."""
    from ..db import col
    from .. import profile as profile_mod
    site_id = site["site_id"]
    rs = ruleset or _ruleset.load()
    pages = list((crawl or {}).get("pages") or [])
    prof = profile_mod.latest(site_id) if profile is _UNSET else profile
    kw_set = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    prompts = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps["version"]}).sort([("code", 1), ("_id", 1)])) if ps else []
    targets, targets_run_id = _latest_targets(site_id)
    runs, runs_month = _latest_runs(site_id, ps["version"] if ps else None)
    gsc = _latest_snapshot("ve_gsc_snapshots", site_id) if gsc is _UNSET else gsc
    ga4 = _latest_snapshot("ve_ga4_snapshots", site_id) if ga4 is _UNSET else ga4
    bing = _latest_snapshot("ve_bing_snapshots", site_id) if bing is _UNSET else bing
    gtm = _gtm_snapshot(site_id) if gtm is _UNSET else gtm
    dfs = _latest_dfs(site_id)
    now = datetime.now(timezone.utc)
    clarity = _clarity(site_id, now) if clarity is _UNSET else clarity
    ranked = list(keywords) if keywords else list((dfs.get("ranked_keywords") or {}).get("items") or [])
    ok_pages = [p for p in pages if _ok_page(p)]
    by_url = {}
    for p in pages:
        for u in (p.get("url"), p.get("final_url")):
            if u:
                by_url.setdefault(_norm(u), p)
    missing = [label for label, have in (
        ("crawl", bool(ok_pages)), ("business profile", bool(prof)), ("keyword shortlist", bool(kw_set and kw_set.get("items"))),
        ("prompt set", bool(prompts)), ("targets", bool(targets)), ("Search Console", bool(gsc)), ("GA4", bool(ga4)), ("Bing", bool(bing)),
        ("DataForSEO ranked keywords", bool(ranked)), ("AI answer runs", bool(runs)),
    ) if not have]
    return {
        "site": site, "site_id": site_id, "host": site.get("host"),
        "crawl": crawl or {}, "crawl_id": crawl_id, "base": (crawl or {}).get("base"),
        "pages": pages, "ok_pages": ok_pages, "pages_by_url": by_url,
        "profile": prof,
        "targets": targets, "targets_run_id": targets_run_id,
        "keyword_set": kw_set, "keywords": list((kw_set or {}).get("items") or []),
        "prompt_set": ps, "prompts": prompts,
        "gsc": gsc, "ga4": ga4, "bing": bing,
        # Tag Manager: None (not connected, or no ok pull in 8 days) or the newest ve_gtm_snapshots doc (live version summary).
        "gtm": gtm,
        "dfs": dfs, "ranked_keywords": ranked,
        # platform_runs_week is kept for older readers; it holds the same month start.
        "platform_runs": runs, "platform_runs_month": runs_month, "platform_runs_week": runs_month,
        "inventory": list(inventory or []),
        "ruleset": rs, "ruleset_version": rs["version"],
        # Microsoft Clarity: None (not connected) or {project_id, since, days, rows: [ve_clarity_daily docs, device "all"]}.
        "clarity": clarity,
        "missing": missing, "now": now,
    }


def section(ctx: dict, name: str) -> dict:
    """A family's own yaml section (families.<name>), or {} when it has none."""
    return ((ctx.get("ruleset") or {}).get("families") or {}).get(name) or {}


norm_url = _norm


# ---------------- findings ----------------

def _priority(severity) -> int:
    if isinstance(severity, int) and severity in PRIORITY_SEVERITY:
        return severity
    p = SEVERITY_PRIORITY.get(str(severity).lower())
    if p is None:
        raise ValueError(f"severity must be high, medium, low or 1 to 3, not {severity!r}")
    return p


def _no_dashes(text):
    """No em or en dashes in stored copy: a dash between two numbers becomes "to", any other one a comma."""
    if not isinstance(text, str):
        return text
    return _DASHES.sub(", ", _RANGE_DASH.sub(" to ", text))


def make_finding(rule_id: str, family: str, url: str | None, *, severity, problem: str, fix: str, metrics: dict | None = None,
                 selector: str | None = None, apply_field: str | None = None, query: str | None = None, prompt_id: str | None = None,
                 competitor_source: str | None = None, data_missing: list | None = None) -> dict:
    """One finding in the shape the analyze pipeline stores and turns into a recommendation.

    rule_id      "<family module>.<check>", stable across runs (dedupe and resolve key with url, query, prompt_id, competitor_source)
    family       display group shown in the app and used by the scores ("GEO", "Content", "Indexing", ...)
    url          the page the finding is about (None only for site wide findings with no page)
    severity     "high" | "medium" | "low" or priority 1 | 2 | 3
    problem/fix  plain text (em and en dashes are replaced; write without them)
    metrics      the real measured values behind the finding (never estimates)
    apply_field  "seo_title" | "seo_description" when Claude may suggest replacement text, else None
    query, prompt_id, competitor_source   optional rec fields (spec 5.10)
    data_missing list of data sources the finding could not use (for "what is missing" findings)
    """
    if not rule_id or "." not in rule_id:
        raise ValueError("rule_id must look like '<family>.<check>'")
    m = dict(metrics or {})
    if data_missing:
        m["data_missing"] = list(data_missing)
    return {"rule_id": rule_id, "family": family, "priority": _priority(severity), "url": url,
            "problem": _no_dashes(problem), "fix": _no_dashes(fix), "evidence": {"metrics": m, "selector": selector},
            "apply_field": apply_field, "query": query, "prompt_id": str(prompt_id) if prompt_id is not None else None,
            "competitor_source": competitor_source}


def finding_from_spec(ctx: dict, name: str, rule_id: str, url: str | None, *, metrics: dict | None = None, selector: str | None = None,
                      apply_field: str | None = None, query: str | None = None, prompt_id: str | None = None,
                      competitor_source: str | None = None, data_missing: list | None = None, severity=None, **values) -> dict:
    """make_finding with family, priority, problem and fix from families.<name>.rules.<rule_id> in the yaml.
    Templates are filled from the family's thresholds plus **values."""
    sec = section(ctx, name)
    spec = (sec.get("rules") or {})[rule_id]
    v = {**(sec.get("thresholds") or {}), **values}
    return make_finding(rule_id, spec["family"], url, severity=severity if severity is not None else spec["priority"],
                        problem=_ruleset.fmt(spec["problem"], **v), fix=_ruleset.fmt(spec["fix"], **v), metrics=metrics, selector=selector,
                        apply_field=apply_field, query=query, prompt_id=prompt_id, competitor_source=competitor_source, data_missing=data_missing)


def rec_key(x: dict) -> tuple:
    """Dedupe key of a finding or recommendation. Core rules have no query/prompt/competitor, so it is (rule_id, url, None, None, None).
    Fields filled by enrich() (listed in x["enrichment"]["fields"]) are context, not identity, so they are left out of the key.
    A family may also list fields in x["key_ignores"] (any of url, query, prompt_id, competitor_source) that describe the
    finding but are not its identity (citation_gap: one rec per prompt, whatever source wins this month)."""
    skip = set((x.get("enrichment") or {}).get("fields") or []) | set(x.get("key_ignores") or [])
    return (x.get("rule_id"), x.get("url") if "url" not in skip else None,
            *((x.get(k) or None) if k not in skip else None for k in REC_OPTIONAL_FIELDS))


def enrich(findings: list, ctx: dict) -> list:
    """Spec 5.10: fill query and competitor_source on every finding that has none (see _enrich.py). Returns notes."""
    from ._enrich import enrich as _run
    return _run(findings, ctx)


# ---------------- running ----------------

def run_families(ctx: dict, modules: list | None = None) -> dict:
    """Run every family. Returns {"findings": [...], "status": {name: {...}}, "checked": {name: None | set(rule_ids)}, "notes": [...],
    "fired": set(rec_key) of every valid finding, including those past MAX_FINDINGS_PER_FAMILY}.
    Only families with status "ok" appear in "checked" (None means all their rules); only their open recs can be resolved."""
    notes: list[str] = []
    if modules is None:
        modules, notes = discover()
    rv = ctx.get("ruleset_version") or _ruleset.version()
    findings, status, checked, fired = [], {}, {}, set()
    for name, mod in modules:
        prefix = name + "."
        try:
            res = mod.evaluate(ctx)
        except Skip as e:
            status[name] = {"status": "skipped", "findings": 0, "note": str(e) or None}
            if str(e):
                notes.append(f"Rule family {name} skipped: {e}")
            continue
        except Exception as e:  # noqa: BLE001 - one family must never break the analysis
            log.error("family %s failed: %s", name, traceback.format_exc())
            status[name] = {"status": "error", "findings": 0, "note": f"{type(e).__name__}: {str(e)[:200]}"}
            notes.append(f"Rule family {name} failed ({type(e).__name__}); its recommendations were left as they were.")
            continue
        fam_notes, fam_checked = [], None
        if isinstance(res, dict):
            fam_notes = [str(n) for n in res.get("notes") or []]
            fam_checked = res.get("checked")
            res = res.get("findings") or []
        good, seen, dropped = [], set(), 0
        for f in res or []:
            if not isinstance(f, dict) or not str(f.get("rule_id") or "").startswith(prefix) or not f.get("problem") or not f.get("fix"):
                dropped += 1
                continue
            f = {**f, "rule_family": name, "ruleset_version": rv}
            f.setdefault("apply_field", None)
            f.setdefault("evidence", {"metrics": {}, "selector": None})
            f["evidence"].setdefault("metrics", {})
            for k in REC_OPTIONAL_FIELDS:
                f.setdefault(k, None)
            k = rec_key(f)
            if k in seen:
                continue
            seen.add(k)
            good.append(f)
        if dropped:
            fam_notes.append(f"{dropped} finding(s) dropped: rule_id must start with '{prefix}' and problem and fix must be set.")
        # Every finding that fired counts for resolving, even past the cap: a capped finding must not resolve its open rec.
        fired |= seen
        if len(good) > MAX_FINDINGS_PER_FAMILY:
            good.sort(key=lambda f: f.get("priority") or 3)  # stable: keep the most urgent findings when capping
            fam_notes.append(f"{len(good)} findings, only the first {MAX_FINDINGS_PER_FAMILY} by priority were kept this run.")
            good = good[:MAX_FINDINGS_PER_FAMILY]
        # None = every rule of this family was checked; a set = only those rules.
        checked[name] = None if fam_checked is None else {r for r in fam_checked if str(r).startswith(prefix)}
        status[name] = {"status": "ok", "findings": len(good), "note": "; ".join(fam_notes) or None}
        notes += [f"Rule family {name}: {n}" for n in fam_notes]
        findings += good
    return {"findings": findings, "status": status, "checked": checked, "notes": notes, "fired": fired}


def can_resolve(rec: dict, result: dict) -> bool:
    """A family rec may be resolved only when its family ran successfully and checked that rule this run."""
    fam = rec.get("rule_family") or str(rec.get("rule_id") or "").split(".")[0]
    checked = result.get("checked") or {}
    if fam not in checked:
        return False
    return checked[fam] is None or rec.get("rule_id") in checked[fam]
