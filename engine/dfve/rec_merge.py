"""Merge identical recommendations (QA G05, owner decision 2026-12-10).

Recs on one site, the same URL and the same field whose proposed text or value is identical are ONE recommendation:
applying the text fixes every rule behind it, so the owner decides once.

Group key: (site_id, normalised URL, field, normalised proposed value). field is apply.field, else copy_kind; the
proposed value is apply.value, else copy. A rec without a field, a URL or a proposed value is never merged.
Normalised: NFKC, whitespace collapsed, trimmed, case folded; URL without scheme, www, #fragment, trailing slash.

The merged rec is one of the group's docs (the primary), with these extra fields:
  rule_ids      every rule it covers, the primary's rule first (rule_id stays the primary's rule)
  finding_ids   ve_findings ids of the members in the latest crawl that fired (strings)
  merged_from   how many rules (members) it covers
  merge_key     "<norm url>|<field>|<sha1 of the normalised value, 16 hex>"
  members       one entry per rule: {rule_id, key (the rec_key, as a list), rec_id (the doc it came from), family,
                rule_family, priority, problem, fix, evidence, status (its status when merged), finding_id,
                exception (that rule's own accepted exception, or None), merged_at}
  priority      the highest priority (lowest number) of the members
The other docs keep their row with status "merged" and merged_into (the primary's _id), merged_at, merged_from_status:
nothing is deleted.

Decision state of the merged rec (never reset):
  any applied > any approved > any applied_not_fixed > any proposed: that status;
  every member an accepted exception (not_applicable, or rejected with a reason): an exception covering every rule;
  every member rejected or an exception, some rejected without a reason: rejected (no exception at rec level).
  A member's own exception is kept on the member when the rec is not an exception as a whole (so the score keeps
  leaving that rule out while its evidence is the same, dfve/scoring.py), and dropped when that evidence changes.
Primary: a doc whose status is the merged status; an already merged rec first, then the earliest created, then the
highest priority, then _id.
So re-analysis keeps the same id: new docs are later and start as proposed.

Points: scoring counts findings per rule (scoring.compute), never recs, so merging changes no score or points.

CLI (one-off clean-up of duplicates made before this change; dry run unless --write):
    python -m dfve.rec_merge [--site <site_id>] [--write --db-name <MONGODB_DB>]"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import unicodedata
from datetime import datetime, timezone

from . import config, families, scoring
from .db import col

MERGED = "merged"
MERGEABLE = ("proposed", "approved", "applied", "applied_not_fixed", "rejected", "not_applicable")
STATUS_ORDER = ("applied", "approved", "applied_not_fixed", "proposed")
EXCEPTIONS = scoring.EXCEPTION_STATUSES
MEMBER_FIELDS = ("family", "rule_family", "priority", "problem", "fix", "evidence")


def _now():
    return datetime.now(timezone.utc)


def norm_url(u: str | None) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0]).rstrip("/").lower()


def norm_value(v) -> str:
    if v is None:
        return ""
    s = v if isinstance(v, str) else json.dumps(v, sort_keys=True, default=str)
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s)).strip().casefold()


def proposal(r: dict) -> tuple[str, str] | None:
    """(field, normalised value) of what the rec proposes, or None when it proposes no text or value."""
    ap = r.get("apply") if isinstance(r.get("apply"), dict) else {}
    field = ap.get("field") or r.get("copy_kind")
    value = norm_value(ap.get("value") if ap.get("value") is not None else r.get("copy"))
    if not field or not value or not r.get("url"):
        return None
    return field, value


def merge_key(r: dict) -> str | None:
    p = proposal(r)
    if not p:
        return None
    return f"{norm_url(r['url'])}|{p[0]}|{hashlib.sha1(p[1].encode()).hexdigest()[:16]}"


def keys_of(r: dict) -> list[tuple]:
    """Every rec_key (dfve/families.rec_key) a rec stands for: one per member of a merged rec."""
    if r.get("members"):
        return [tuple(m["key"]) for m in r["members"]]
    return [families.rec_key(r)]


def rule_ids_of(r: dict) -> list:
    return list(r.get("rule_ids") or [r.get("rule_id")])


def _member_exception(r: dict) -> dict | None:
    """A plain rec's accepted exception, as a member exception (with the evidence hash it was decided on)."""
    h = scoring.exception_hash(r)
    if not h:
        return None
    ex = r.get("exception") or {}
    return {"status": r["status"], "reason": str(ex.get("reason")).strip(), "evidence_hash": h,
            "decided_at": r.get("decided_at") or ex.get("decided_at"), "by": ex.get("by")}


def member_of(r: dict, now=None) -> dict:
    return {"rule_id": r.get("rule_id"), "key": list(families.rec_key(r)), "rec_id": str(r["_id"]),
            **{k: r.get(k) for k in MEMBER_FIELDS}, "status": r.get("status"), "finding_id": None,
            "exception": _member_exception(r), "merged_at": now}


def members_of(r: dict, now=None) -> list[dict]:
    """The members of a rec, each carrying the exception that covers it (a merged rec's own exception covers all)."""
    if not r.get("members"):
        return [member_of(r, now)]
    out = []
    rec_ex = scoring.exception_hash(r)
    ex = r.get("exception") or {}
    for m in r["members"]:
        m = dict(m)
        if rec_ex and not (m.get("exception") or {}).get("reason"):
            m["exception"] = {"status": r["status"], "reason": str(ex.get("reason")).strip(),
                              "evidence_hash": scoring.member_hash(r, m), "decided_at": r.get("decided_at") or ex.get("decided_at"),
                              "by": ex.get("by")}
        out.append(m)
    return out


def merged_status(docs: list[dict]) -> str:
    sts = {d["status"] for d in docs}
    for s in STATUS_ORDER:
        if s in sts:
            return s
    if all(scoring.exception_hash(d) for d in docs):
        return "not_applicable" if "not_applicable" in sts else "rejected"
    return "rejected"


def _created(d):
    c = d.get("created_at")
    if isinstance(c, datetime):
        return c if c.tzinfo else c.replace(tzinfo=timezone.utc)
    return datetime.max.replace(tzinfo=timezone.utc)


def pick_primary(docs: list[dict], status: str) -> dict:
    cands = [d for d in docs if d["status"] == status] or docs
    return sorted(cands, key=lambda d: (0 if d.get("members") else 1, _created(d), _prio(d.get("priority")), str(d["_id"])))[0]


def _prio(p):
    try:
        return int(p)
    except (TypeError, ValueError):
        return 99


def plan_group(docs: list[dict], fired: dict | None = None, now=None) -> dict | None:
    """What merging these docs (one merge key) does: {primary, set, absorb, status} or None when nothing changes.
    fired: {rec_key: finding} of this crawl (finding may carry _finding_id); refreshes members' finding ids and,
    for recs that are not an exception, their evidence."""
    now = now or _now()
    fired = fired or {}
    status = merged_status(docs)
    primary = pick_primary(docs, status)
    others = [d for d in docs if d["_id"] != primary["_id"]]
    # Members: the primary's first, then the others' (earliest first); one per rec_key, the strongest status wins.
    members, seen = [], {}
    for d in [primary] + sorted(others, key=lambda d: (_created(d), str(d["_id"]))):
        for m in members_of(d, now):
            k = tuple(m["key"])
            if k in seen:
                continue
            seen[k] = True
            if m.get("merged_at") is None:
                m["merged_at"] = now
            members.append(m)
    all_exc = all((m.get("exception") or {}).get("reason") for m in members)
    is_exc = status in EXCEPTIONS and all_exc
    for m in members:
        f = fired.get(tuple(m["key"]))
        if f is not None:
            if f.get("_finding_id"):
                m["finding_id"] = f["_finding_id"]
            if not is_exc and f.get("evidence") is not None and not (m.get("exception") or {}).get("reason"):
                m["evidence"] = f.get("evidence")
    if not others and primary.get("members") and _same(primary["members"], members) and primary.get("finding_ids") == _fids(members):
        return None  # already merged, nothing new
    if not others and not primary.get("members"):
        return None  # a single rec: nothing to merge
    rule_ids = []
    for m in members:
        if m["rule_id"] not in rule_ids:
            rule_ids.append(m["rule_id"])
    pset = {"members": members, "rule_ids": rule_ids, "finding_ids": _fids(members), "merged_from": len(members),
            "merge_key": merge_key(primary), "priority": min((_prio(m.get("priority")) for m in members), default=_prio(primary.get("priority"))),
            "updated_at": now}
    if not primary.get("members"):
        pset["merged_at"] = now
    if status != primary["status"]:
        pset["status"] = status
    if is_exc:
        if not scoring.exception_hash(primary):
            reasons = []
            for m in members:
                r = m["exception"]["reason"]
                if r not in reasons:
                    reasons.append(r)
            pset["exception"] = {"reason": " / ".join(reasons)[:500], "decided_at": max((m["exception"].get("decided_at") for m in members
                                                                                        if isinstance(m["exception"].get("decided_at"), datetime)), default=now),
                                 "by": "engine:merge", "evidence": primary.get("evidence")}
    elif primary.get("exception"):
        pset["exception"] = None  # the rec as a whole is open again; each covered rule keeps its own exception on its member
    return {"primary": primary, "set": pset, "absorb": others, "status": status}


def _fids(members):
    return [m["finding_id"] for m in members if m.get("finding_id")]


def _same(a, b):
    strip = lambda ms: json.dumps([{k: v for k, v in m.items() if k != "merged_at"} for m in ms], sort_keys=True, default=str)  # noqa: E731
    return strip(a) == strip(b)


def reraise(rc, r: dict, fired_ev: dict, now) -> int:
    """ENG-05 for a merged rec: an exception comes back when the evidence of a rule it covers changed.
    The rec as a whole an exception: any covered rule whose evidence changed makes it proposed again; the other rules
    keep their exception on their member. Otherwise: a member's own exception is dropped when its evidence changed.
    Returns 1 when the rec was opened again."""
    members = members_of(r)
    changed = False
    for m in members:
        f = fired_ev.get(tuple(m["key"]))
        mex = m.get("exception") or {}
        if f is not None and mex.get("reason") and mex.get("evidence_hash") != scoring.evidence_hash(f.get("evidence")):
            m["exception"] = None
            m["evidence"] = f.get("evidence")
            changed = True
    if not changed:
        return 0
    if scoring.exception_hash(r):
        primary_f = fired_ev.get(families.rec_key(r))
        res = rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": {
            "status": "proposed", "members": members, "evidence": (primary_f or {}).get("evidence") or r.get("evidence"),
            "reraised_at": now, "reraised_from": r["status"], "exception": None,
            "reraised_note": "The evidence changed since this was marked, so it is open again."}})
        if res.matched_count:
            r.update(status="proposed", members=members, exception=None)
            return 1
        return 0
    rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": {"members": members, "updated_at": now}})
    r["members"] = members
    return 0


def groups_of(recs: list[dict]) -> dict:
    out: dict = {}
    for r in recs:
        if r.get("status") not in MERGEABLE:
            continue
        k = merge_key(r)
        if k:
            out.setdefault(k, []).append(r)
    return out


def latest_fired(site_id: str) -> dict:
    """{rec_key: finding with _finding_id} from the site's latest crawl (for the CLI, which has no fresh crawl)."""
    c = col("ve_crawls").find_one({"site_id": site_id}, sort=[("created_at", -1)])
    if not c:
        return {}
    out = {}
    for f in col("ve_findings").find({"crawl_id": c["_id"]}, {"rule_id": 1, "url": 1, "query": 1, "prompt_id": 1, "competitor_source": 1,
                                                            "enrichment": 1, "key_ignores": 1}):
        out.setdefault(families.rec_key(f), {"_finding_id": str(f["_id"])})
    return out


def merge_site(site_id: str, *, fired: dict | None = None, write: bool = True, now=None) -> dict:
    """Merge every group of identical recs of one site. Returns {site_id, groups, absorbed, merged_recs: [...]}.
    write=False only reports what would change."""
    now = now or _now()
    rc = col("ve_recommendations")
    recs = list(rc.find({"site_id": site_id, "status": {"$in": list(MERGEABLE)}}))
    if fired is None:
        fired = latest_fired(site_id)
    out = {"site_id": site_id, "groups": 0, "absorbed": 0, "updated": 0, "merged_recs": []}
    for key, docs in sorted(groups_of(recs).items()):
        p = plan_group(docs, fired, now)
        if not p:
            continue
        if p["absorb"]:
            out["groups"] += 1
        out["absorbed"] += len(p["absorb"])
        out["updated"] += 1
        out["merged_recs"].append({"id": str(p["primary"]["_id"]), "merge_key": key, "status": p["status"],
                                   "rule_ids": p["set"]["rule_ids"], "absorbed": [str(d["_id"]) for d in p["absorb"]],
                                   "absorbed_statuses": [d["status"] for d in p["absorb"]]})
        if not write:
            continue
        rc.update_one({"_id": p["primary"]["_id"], "status": p["primary"]["status"]}, {"$set": p["set"]})
        for d in p["absorb"]:
            rc.update_one({"_id": d["_id"], "status": d["status"]}, {"$set": {
                "status": MERGED, "merged_into": p["primary"]["_id"], "merged_at": now, "merged_from_status": d["status"]}})
    return out


def migrate(site_id: str | None = None, *, write: bool = False) -> dict:
    """One-off clean-up of duplicate recs made before G05 merging: every site (or one), dry run unless write."""
    q = {"status": {"$in": list(MERGEABLE)}}
    if site_id:
        q["site_id"] = site_id
    sites = sorted(col("ve_recommendations").distinct("site_id", q))
    res = [merge_site(s, write=write) for s in sites]
    return {"db": config.MONGODB_DB, "write": write, "sites": len(sites), "groups": sum(r["groups"] for r in res),
            "absorbed": sum(r["absorbed"] for r in res), "results": [r for r in res if r["updated"]]}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Merge recommendations with the same URL, field and proposed text (QA G05). Dry run by default.")
    ap.add_argument("--site", help="one site_id (default: every site)")
    ap.add_argument("--write", action="store_true", help="store the merge (default: dry run, nothing is written)")
    ap.add_argument("--db-name", help="with --write: must equal MONGODB_DB, so a write names the database it changes")
    a = ap.parse_args(argv)
    if a.write and a.db_name != config.MONGODB_DB:
        print(f"refused: --write needs --db-name {config.MONGODB_DB} (the database this would change)", file=sys.stderr)
        return 2
    out = migrate(a.site, write=a.write)
    print(json.dumps(out, indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
