"""The SEO and GEO optimisation scores (method opt-2, owner decision 2026-12-09).

Both scores count only what DoctorFizz and the plugin can check and fix, so a
site that passes every check scores 100. Rankings, AI citations, AI mentions
and share of voice are results: measure.py stores them next to the scores.

The weights, the family to part mapping, the site checks and the data each
rule needs all live in the ruleset (engine/rules/v1.yaml, section "scoring").

Each part (technical, on_page, readiness, content) is a weighted checklist:
  site check     pass (1) or fail (0); weight = the rule's priority weight
  page rule      1 - failing crawled pages / pages checked
  counted rule   1 - findings / the denominator stored on the crawl
                 (FAQ markup: pages with question headings; question gaps:
                 question searches in Search Console)
part score = sum(weight x pass share) / sum(weight) over the rules checked.
score      = parts weighted by the score weights, over the parts with data.
coverage   = share of the rule weight that was checked this run. A rule whose
             data was not checked (Search Console not connected, a rule family
             skipped, stale data) leaves the checklist; it is never a pass. A
             score with coverage under min_coverage_to_publish is kept as
             partial and not published as the headline score.
Accepted exceptions (a finding marked not applicable, or rejected with a reason)
leave numerator and denominator while the evidence is the same; when the evidence
changes they count again.
points (per failing rule) = score points the site gains when that rule passes.

Each check row and each blocker also carries (GOAL-12, GOAL-04):
  evidence  {finding_count, urls (up to 5 failing URLs), queries (up to 5 queries
            or prompts named in the findings' evidence)}: the findings behind it.
  fix_by    who fixes it: "theme" (the rule says so in v1.yaml: the theme or the
            site owner changes it, the plugin cannot), "plugin_auto" (only for rules
            v1.yaml marks so), "approve_apply" (an open recommendation of the rule
            carries an apply payload the owner can approve), else "manual".
  open_recs open recommendations of the rule (when measure passes them).
Theme fixes (site.lang_missing, site.viewport_missing, page.needs_js,
clarity.js_errors) stay inside the scores and count exactly as before: the site
owner can fix them, so 100 is still reachable. fix_by only says who does the fix.

plan_to_100 (GOAL-11): every failing checked rule ordered by points, with the
score expected after each step (cumulative; 100 only when every check ran, the
same 99 rule as the score), and the checks that did not run with the reason. Each step carries
the evidence of its check (failing URLs, queries). by_fix_by sums the steps per fix_by with the
score once only those steps pass; automatic_expected_score is the score once every plugin_auto
and approve_apply step passes."""
from __future__ import annotations

import hashlib
import json
import re

from . import ruleset

PAGE_COUNT_FETCHED = {"page.unreachable", "page.http_error", "page.sitemap_redirect"}
OPEN_REC_STATUSES = ("proposed", "approved", "applied_not_fixed")
FIX_BY_RULESET = ("theme", "plugin_auto")
EVIDENCE_MAX = 5
FIX_BY_LABELS = {"plugin_auto": "The plugin applies it", "approve_apply": "The plugin applies it after approval",
                 "theme": "Theme fix", "manual": "By hand"}
AUTOMATIC_FIX_BY = ("plugin_auto", "approve_apply")


def cfg() -> dict:
    return ruleset.section("scoring")


def method_version() -> str:
    return cfg().get("method_version") or "opt-2"


def norm_url(u: str | None) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0].split("?")[0]).rstrip("/").lower()


def evidence_hash(evidence) -> str | None:
    """Hash of a finding's evidence metrics (what an accepted exception was decided on)."""
    if not isinstance(evidence, dict):
        return None
    m = evidence.get("metrics") if "metrics" in evidence else evidence
    return hashlib.sha1(json.dumps(m, sort_keys=True, default=str).encode()).hexdigest()[:16]


EXCEPTION_STATUSES = ("not_applicable", "rejected")


def exception_hash(rec: dict) -> str | None:
    """The evidence hash an accepted exception was decided on; None when the rec is not an accepted exception.
    A rejection counts as an exception only when it carries a reason."""
    ex = rec.get("exception") if isinstance(rec.get("exception"), dict) else None
    if rec.get("status") not in EXCEPTION_STATUSES or not ex or not str(ex.get("reason") or "").strip():
        return None
    return ex.get("evidence_hash") or evidence_hash(ex.get("evidence") if ex.get("evidence") is not None else rec.get("evidence")) or "none"


def member_hash(rec: dict, m: dict) -> str | None:
    """The evidence hash a merged rec's own exception (dfve/rec_merge.py) was decided on, for one member (rule):
    the member's evidence the decision stored (exception.member_evidence, written by the app), else the rec's
    exception hash for the primary rule, else the member's evidence (frozen while the rec is an exception)."""
    ex = rec.get("exception") if isinstance(rec.get("exception"), dict) else {}
    for me in ex.get("member_evidence") or []:
        if isinstance(me, dict) and list(me.get("key") or []) == list(m.get("key") or []):
            return evidence_hash(me.get("evidence")) or "none"
    if m.get("rule_id") == rec.get("rule_id"):
        return exception_hash(rec)
    return evidence_hash(m.get("evidence")) or "none"


def member_exceptions(rec: dict) -> list[tuple]:
    """[(rule_id, {status, reason, evidence_hash, decided_at})] of a merged rec (QA G05): every member when the rec
    as a whole is an accepted exception, else the members that keep their own exception."""
    out = []
    rec_h = exception_hash(rec)
    for m in rec.get("members") or []:
        mex = m.get("exception") if isinstance(m.get("exception"), dict) else None
        if mex and str(mex.get("reason") or "").strip():
            out.append((m.get("rule_id"), {"status": mex.get("status") or rec.get("status"), "reason": str(mex["reason"]).strip(),
                                           "evidence_hash": mex.get("evidence_hash") or evidence_hash(m.get("evidence")) or "none",
                                           "decided_at": mex.get("decided_at")}))
        elif rec_h:
            out.append((m.get("rule_id"), {"status": rec["status"], "reason": str(rec["exception"]["reason"]).strip(),
                                           "evidence_hash": member_hash(rec, m), "decided_at": rec.get("decided_at")}))
    return out


# Recs that may carry an accepted exception: a rec marked as one, or a merged rec whose members keep their own.
EXCEPTION_PROJECTION = {"rule_id": 1, "url": 1, "status": 1, "exception": 1, "evidence": 1, "decided_at": 1, "members": 1}


def exception_filter(site_id: str) -> dict:
    return {"site_id": site_id, "$or": [{"status": {"$in": list(EXCEPTION_STATUSES)}, "exception": {"$ne": None}},
                                        {"status": {"$in": list(OPEN_REC_STATUSES) + ["applied", *EXCEPTION_STATUSES]}, "members.exception": {"$type": "object"}}]}


def exceptions_of(recs) -> dict:
    """{(rule_id, norm_url): {status, reason, evidence_hash, decided_at}} for the accepted exceptions among recs.
    A merged rec (members, QA G05) gives one entry per rule it covers."""
    out = {}
    for r in recs:
        if r.get("members"):
            for rid, ex in member_exceptions(r):
                out[(rid, norm_url(r.get("url")))] = ex
            continue
        h = exception_hash(r)
        if h:
            out[(r.get("rule_id"), norm_url(r.get("url")))] = {"status": r["status"], "reason": str(r["exception"]["reason"]).strip(),
                                                              "evidence_hash": h, "decided_at": r.get("decided_at")}
    return out


def all_rules() -> dict:
    """{rule_id: {family, priority, name, rule_family}} for every rule in the ruleset."""
    data = ruleset.load()
    out = {}
    for sec in ("crawl", "signals"):
        for rid, r in ((data.get(sec) or {}).get("rules") or {}).items():
            if isinstance(r, dict) and r.get("family"):
                out[rid] = {"family": r["family"], "priority": r.get("priority") or 3, "name": r.get("name") or rid, "rule_family": None,
                            "fix_by": r.get("fix_by")}
    for fname, fam in (data.get("families") or {}).items():
        for rid, r in ((fam or {}).get("rules") or {}).items():
            if isinstance(r, dict) and r.get("family"):
                out[rid] = {"family": r["family"], "priority": r.get("priority") or 3, "name": r.get("name") or rid, "rule_family": fname,
                            "fix_by": r.get("fix_by")}
    return out


def fix_by(rule_id: str, has_apply: bool = False, rules: dict | None = None) -> str:
    """Who fixes a rule: "theme" or "plugin_auto" when v1.yaml marks the rule so, "approve_apply" when an open
    recommendation of the rule carries an apply payload, else "manual"."""
    marked = ((rules if rules is not None else all_rules()).get(rule_id) or {}).get("fix_by")
    if marked in FIX_BY_RULESET:
        return marked
    return "approve_apply" if has_apply else "manual"


def _open_rule_ids(r: dict) -> list:
    """The rules an open rec is open for: a merged rec's members, less those that keep their own accepted exception."""
    if r.get("members"):
        return list(dict.fromkeys(m.get("rule_id") for m in r["members"]
                                  if not str(((m.get("exception") or {}) if isinstance(m.get("exception"), dict) else {}).get("reason") or "").strip()))
    return list(r.get("rule_ids") or [r["rule_id"]])


def open_recs_by_rule(recs) -> dict:
    """{rule_id: {"open": n, "apply": bool}} over open recommendations (statuses OPEN_REC_STATUSES); a merged rec
    counts once for each rule it covers (members that keep their own exception left out)."""
    out: dict = {}
    for r in recs:
        if r.get("status") not in OPEN_REC_STATUSES or not r.get("rule_id"):
            continue
        for rid in _open_rule_ids(r):  # a merged rec (QA G05) is open for every rule it covers
            x = out.setdefault(rid, {"open": 0, "apply": False})
            x["open"] += 1
            x["apply"] = x["apply"] or bool(r.get("apply"))
    return out


_Q_ONE = ("query", "keyword", "prompt")
_Q_MANY = ("queries", "keywords", "prompts")


def evidence_of(findings: list[dict]) -> dict:
    """{finding_count, urls, queries}: up to EVIDENCE_MAX failing URLs and queries or prompts from the findings' evidence."""
    urls, queries = [], []
    for f in findings:
        u = f.get("url")
        if u and u not in urls and len(urls) < EVIDENCE_MAX:
            urls.append(u)
        if len(queries) >= EVIDENCE_MAX:
            continue
        ev = f.get("evidence") if isinstance(f.get("evidence"), dict) else {}
        for src in (ev, ev.get("metrics") if isinstance(ev.get("metrics"), dict) else {}):
            vals = [src.get(k) for k in _Q_ONE] + [x for k in _Q_MANY if isinstance(src.get(k), list) for x in src[k]]
            for v in vals:
                if isinstance(v, str) and v.strip() and v.strip() not in queries and len(queries) < EVIDENCE_MAX:
                    queries.append(v.strip()[:200])
    return {"finding_count": len(findings), "urls": urls, "queries": queries}


def _lookup(table: dict, rule_id: str):
    if rule_id in table:
        return table[rule_id]
    best = None
    for k, v in table.items():
        if k.endswith(".") and rule_id.startswith(k) and (best is None or len(k) > len(best[0])):
            best = (k, v)
    return best[1] if best else None


def part_of(rule_id: str, family: str | None) -> str | None:
    """"seo.technical" ... "geo.content", "not_scored", or None when the family is not mapped (a ruleset error)."""
    c = cfg()
    o = _lookup(c.get("rules") or {}, rule_id)
    if o:
        return o
    if family in (c.get("families") or {}):
        return c["families"][family]
    if family in (c.get("not_scored") or {}):
        return "not_scored"
    return None


def not_scored_reason(rule_id: str, family: str | None) -> str | None:
    c = cfg()
    return (c.get("rule_reasons") or {}).get(rule_id) or (c.get("not_scored") or {}).get(family)


def _prio_weight(p) -> float:
    pw = {int(k): v for k, v in (cfg().get("priority_weights") or {1: 3, 2: 2, 3: 1}).items()}
    try:
        return float(pw.get(int(p)) or 1)
    except (TypeError, ValueError):
        return 1.0


def _checked(rid: str, spec: dict, crawl: dict, findings_by_rule: dict, fresh: set) -> tuple[bool, str | None]:
    """Was this rule checked this run? (checked, reason when not)."""
    c = cfg()
    si = crawl.get("scoring_inputs")
    disc = crawl.get("discovery") or {}
    src = _lookup(c.get("sources") or {}, rid)
    if src:
        if src in ("gsc", "bing", "ga4") and src not in fresh:
            return False, f"no {SOURCE_NAMES[src]} data from the last {(c.get('freshness_days') or {}).get(src, 8)} days"
        if si is not None:
            if src not in (si.get("sources") or []):
                return False, f"{SOURCE_NAMES[src]} data was not part of the last analysis"
            if rid in (si.get("unchecked_rules") or []):
                return False, "this check could not run in the last analysis"
        elif not findings_by_rule.get(rid):
            # Crawls made before scoring_inputs was stored: a data rule counts only when it fired (proof the data was read).
            return False, f"the last analysis did not record whether {SOURCE_NAMES[src]} data was checked"
    field = (c.get("discovery") or {}).get(rid)
    if field and field not in disc:
        return False, "the crawl did not record this check"
    fam = spec.get("rule_family")
    if fam:
        st = ((crawl.get("families") or {}).get(fam) or {}).get("status")
        if st != "ok":
            return False, f"the {fam} rule family did not run in the last analysis" + (f" ({st})" if st else "")
        fc = ((si or {}).get("family_checked") or {})
        if fam in fc and fc[fam] is not None and rid not in fc[fam]:
            return False, f"the {fam} rule family did not check this rule in the last analysis"
    if rid in (c.get("denominators") or {}) and (si or {}).get("denominators", {}).get(rid) is None:
        return False, "the crawl did not store how many pages or searches this check covers"
    return True, None


SOURCE_NAMES = {"gsc": "Search Console", "bing": "Bing Webmaster", "ga4": "GA4", "wordpress": "WordPress inventory", "dataforseo": "DataForSEO keyword"}


def compute(crawl: dict | None, findings: list[dict], *, exceptions: dict | None = None, fresh: set | None = None,
            crawled_urls: set | None = None, recs: dict | None = None) -> dict:
    """Both scores from one crawl. exceptions: {(rule_id, norm_url): {status, reason, evidence_hash, decided_at}};
    fresh: data sources with a snapshot inside their freshness window ({"gsc", "bing", "ga4"});
    crawled_urls: normalised URLs the crawl fetched (empty or None: no filter);
    recs: open recommendations per rule (open_recs_by_rule), for fix_by and open_recs on each row."""
    c = cfg()
    fresh = fresh or set()
    exceptions = exceptions or {}
    rules = all_rules()
    site_rules = set(c.get("site_rules") or [])
    outside = c.get("outside_urls") or []
    recs = recs or {}
    out = {"method": method_version(), "seo": None, "geo": None, "accepted_exceptions": [], "reraised": [], "unmapped_rules": []}
    if not crawl:
        for s in ("seo", "geo"):
            out[s] = _empty(s, "no site crawl in the freshness window")
        return out
    pages = max(0, int(crawl.get("page_count") or 0))
    fetched = max(pages, int(crawl.get("fetched") or pages))
    dens = (crawl.get("scoring_inputs") or {}).get("denominators") or {}
    by_rule: dict = {}
    for f in findings:
        by_rule.setdefault(f["rule_id"], []).append(f)
    for rid in by_rule:
        if rid not in rules and part_of(rid, by_rule[rid][0].get("family")) is None:
            out["unmapped_rules"].append(rid)
    parts: dict = {}
    for rid, spec in sorted(rules.items()):
        part = part_of(rid, spec["family"])
        if part in (None, "not_scored"):
            continue
        score, pname = part.split(".", 1)
        w = _prio_weight(spec["priority"])
        row = {"rule_id": rid, "name": spec["name"], "weight": w, "scope": "site" if rid in site_rules else ("count" if rid in (c.get("denominators") or {}) else "page"),
               "checked": False, "reason": None, "failing": 0, "denominator": None, "pass_share": None, "excepted": 0, "points": 0.0,
               "fix_by": fix_by(rid, bool((recs.get(rid) or {}).get("apply")), rules), "open_recs": (recs.get(rid) or {}).get("open", 0),
               "evidence": evidence_of(by_rule.get(rid) or [])}
        ok, why = _checked(rid, spec, crawl, by_rule, fresh)
        if not ok:
            row["reason"] = why
            parts.setdefault(score, {}).setdefault(pname, []).append(row)
            continue
        fs = by_rule.get(rid) or []
        live, excepted = [], 0
        for f in fs:
            ex = exceptions.get((rid, norm_url(f.get("url"))))
            if ex:
                if ex.get("evidence_hash") and ex["evidence_hash"] != evidence_hash(f.get("evidence")):
                    out["reraised"].append({"rule_id": rid, "url": f.get("url"), "reason": ex.get("reason"),
                                            "note": "The evidence changed since it was marked, so it counts again."})
                else:
                    excepted += 1
                    out["accepted_exceptions"].append({"rule_id": rid, "url": f.get("url"), "status": ex.get("status"),
                                                       "reason": ex.get("reason"), "decided_at": ex.get("decided_at")})
                    continue
            live.append(f)
        row["excepted"] = excepted
        row["evidence"] = evidence_of(live)
        if row["scope"] == "site":
            if fs and not live:
                row.update(checked=False, reason="marked not applicable: " + (exceptions.get((rid, norm_url(fs[0].get("url")))) or {}).get("reason", ""))
                row["accepted"] = True
                parts.setdefault(score, {}).setdefault(pname, []).append(row)
                continue
            if rid == "geo.org_schema_missing" and not pages:
                row.update(checked=False, reason="no page could be read")
                parts.setdefault(score, {}).setdefault(pname, []).append(row)
                continue
            row.update(checked=True, failing=1 if live else 0, denominator=1, pass_share=0.0 if live else 1.0)
        elif row["scope"] == "count":
            den = int(dens.get(rid) or 0) - excepted
            if den <= 0:
                row.update(checked=False, reason="nothing on the site for this check to cover", not_applicable=True)
                parts.setdefault(score, {}).setdefault(pname, []).append(row)
                continue
            n = min(len(live), den)
            row.update(checked=True, failing=n, denominator=den, pass_share=round(1 - n / den, 4))
        else:
            is_outside = any(rid.startswith(p) for p in outside)
            urls, extra = set(), 0
            for f in live:
                u = norm_url(f.get("url"))
                if crawled_urls and u not in crawled_urls:
                    if not is_outside:
                        continue  # a URL this crawl did not fetch (another week's sample or an old URL form)
                    if u not in urls:
                        extra += 1
                urls.add(u)
            base = fetched if rid in PAGE_COUNT_FETCHED else pages
            den = base + extra - excepted
            if den <= 0:
                row.update(checked=False, reason="no page could be read", not_applicable=True)
                parts.setdefault(score, {}).setdefault(pname, []).append(row)
                continue
            n = min(len(urls), den)
            row.update(checked=True, failing=n, denominator=den, pass_share=round(1 - n / den, 4))
            if crawled_urls and not is_outside:  # only the URLs that counted
                row["evidence"] = evidence_of([f for f in live if norm_url(f.get("url")) in crawled_urls])
        parts.setdefault(score, {}).setdefault(pname, []).append(row)
    for s in ("seo", "geo"):
        out[s] = _combine(s, parts.get(s) or {})
    return out


def _empty(score: str, why: str) -> dict:
    weights = (cfg().get("scores") or {}).get(score) or {}
    return {"score": None, "value": None, "status": "no_data", "coverage": 0.0, "complete": False, "partial_label": None,
            "reason": why, "parts": {p: None for p in weights}, "detail": {}, "blockers": [], "weights": weights}


def _combine(score: str, parts: dict) -> dict:
    c = cfg()
    weights = (c.get("scores") or {}).get(score) or {}
    detail, pvals = {}, {}
    total_w = sum(weights.values()) or 1
    cov_sum = 0.0
    for pname, pw in weights.items():
        rows = parts.get(pname) or []
        applicable = [r for r in rows if not r.get("not_applicable") and not r.get("accepted")]
        tw = sum(r["weight"] for r in applicable)
        cw = sum(r["weight"] for r in applicable if r["checked"])
        val = 100 * sum(r["weight"] * r["pass_share"] for r in applicable if r["checked"]) / cw if cw else None
        pcov = cw / tw if tw else 0.0
        cov_sum += pw * pcov
        pvals[pname] = val
        detail[pname] = {"score": _round(val), "weight": pw, "coverage": round(pcov, 4),
                         "checked_weight": cw, "total_weight": tw, "checks": rows}
    have = {k: v for k, v in pvals.items() if v is not None}
    if not have:
        out = _empty(score, "no check of this score could run")
        out["detail"] = detail
        return out
    hw = sum(weights[k] for k in have)
    value = sum(have[k] * weights[k] for k in have) / hw
    # points: score points the site gains when one failing rule passes
    blockers = []
    for pname, v in have.items():
        d = detail[pname]
        for r in d["checks"]:
            if r["checked"] and r["pass_share"] is not None and r["pass_share"] < 1:
                r["points"] = round(100 * (weights[pname] / hw) * r["weight"] * (1 - r["pass_share"]) / d["checked_weight"], 2)
                blockers.append({"part": pname, "rule_id": r["rule_id"], "name": r["name"], "points": r["points"],
                                 "failing": r["failing"], "denominator": r["denominator"], "scope": r["scope"],
                                 "points_per_fix": round(r["points"] / r["failing"], 2) if r["failing"] else r["points"],
                                 "fix_by": r.get("fix_by"), "open_recs": r.get("open_recs", 0), "evidence": r.get("evidence")})
    blockers.sort(key=lambda b: -b["points"])
    coverage = round(cov_sum / total_w, 4)
    publish = coverage >= float(c.get("min_coverage_to_publish") or 0.7)
    names = c.get("part_names") or {}
    label = None
    if not publish:
        label = "partial: " + " and ".join(names.get(k) or k for k in have) + " only" if len(have) < len(weights) \
            else f"partial: {round(coverage * 100)}% of the checks ran"
    shown = _round(value)
    if shown == 100 and coverage < 0.9999:
        shown = 99  # 100 means every check ran and passed; a check that could not run is never a pass
    return {"score": shown if publish else None, "value": shown, "status": "complete" if coverage >= 0.9999 else ("published" if publish else "partial"),
            "coverage": coverage, "complete": coverage >= 0.9999, "partial_label": label, "reason": None if publish else
            f"Only {round(coverage * 100)}% of the checks could run, under the {round(float(c.get('min_coverage_to_publish') or 0.7) * 100)}% needed to publish the score.",
            "parts": {k: _round(v) for k, v in pvals.items()}, "detail": detail, "blockers": blockers[:40], "weights": weights}


def _round(v):
    """Round for display, but never show 100 while a check still fails (99.6 is 99, not 100)."""
    if v is None:
        return None
    return 99 if 99 < v < 100 else round(v)


def _shown(v: float, complete: bool):
    """The score as it would be shown: the _round rule, and 100 only when every check ran."""
    x = _round(min(100.0, round(v, 6)))
    return 99 if x == 100 and not complete else x


def plan_to_100(sc: dict) -> dict:
    """{seo: {...}, geo: {...}, note}: per score {current, reachable, complete, coverage, steps, not_checked}.
    steps: every failing checked rule, most points first: {part, rule_id, name, points, failing, denominator, scope,
    fix_by, open_recs, expected_score} where expected_score is the score after this step and every step before it.
    reachable: 100 when every check ran, else 99 (a check that did not run is never a pass); None without a score.
    not_checked: the checks that did not run, with the reason (they lower coverage, never count as a pass)."""
    out = {"note": "Steps are every failing check, most points first; expected_score is the score once this step and the ones "
                   "above it pass. 100 needs every check to run; checks that did not run are listed in not_checked."}
    for s in ("seo", "geo"):
        r = (sc or {}).get(s) or {}
        det = r.get("detail") or {}
        weights = r.get("weights") or {}
        have = {p: d for p, d in det.items() if d and d.get("checked_weight") and p in weights}
        hw = sum(weights[p] for p in have)
        complete = bool(r.get("complete"))
        steps, not_checked, value = [], [], None
        if have and hw:
            value = sum(weights[p] * 100 * sum(x["weight"] * x["pass_share"] for x in d["checks"] if x["checked"]) / d["checked_weight"]
                        for p, d in have.items()) / hw
            for p, d in have.items():
                for x in d["checks"]:
                    if x["checked"] and x["pass_share"] is not None and x["pass_share"] < 1:
                        raw = 100 * (weights[p] / hw) * x["weight"] * (1 - x["pass_share"]) / d["checked_weight"]
                        steps.append((raw, {"part": p, "rule_id": x["rule_id"], "name": x["name"], "points": x.get("points") or round(raw, 2),
                                            "failing": x["failing"], "denominator": x["denominator"], "scope": x["scope"],
                                            "fix_by": x.get("fix_by"), "open_recs": x.get("open_recs", 0),
                                            "evidence": x.get("evidence")}))
        steps.sort(key=lambda t: (-t[0], t[1]["rule_id"]))
        cum, rows = value, []
        groups: dict = {}
        for raw, row in steps:
            cum += raw
            rows.append({**row, "expected_score": _shown(cum, complete)})
            g = groups.setdefault(row.get("fix_by") or "manual", {"steps": 0, "raw": 0.0})
            g["steps"] += 1
            g["raw"] += raw
        # Who fixes how much: per fix_by the steps, their points and the score once only those steps pass.
        by_fix_by = {f: {"label": FIX_BY_LABELS.get(f, f), "steps": g["steps"], "points": round(g["raw"], 2),
                         "expected_score": _shown(value + g["raw"], complete)} for f, g in groups.items()} if value is not None else {}
        auto_raw = sum(g["raw"] for f, g in groups.items() if f in AUTOMATIC_FIX_BY)
        for p, d in det.items():
            for x in (d or {}).get("checks") or []:
                if not x["checked"] and not x.get("not_applicable") and not x.get("accepted"):
                    not_checked.append({"part": p, "rule_id": x["rule_id"], "name": x["name"], "reason": x.get("reason"),
                                        "fix_by": x.get("fix_by")})
        out[s] = {"current": r.get("value"), "reachable": (100 if complete else 99) if value is not None else None,
                  "complete": complete, "coverage": r.get("coverage"), "status": r.get("status"), "steps": rows,
                  "not_checked": not_checked, "by_fix_by": by_fix_by,
                  # The plugin's share of the plan (owner goal: automatic once the plugin connects): the score once every
                  # step the plugin applies (on its own or after approval) passes.
                  "automatic_expected_score": _shown(value + auto_raw, complete) if value is not None else None,
                  "reason": None if value is not None else (r.get("reason") or "no check of this score could run")}
    return out


def mapping_report() -> dict:
    """Every family and rule with the part it feeds (for the tests and the docs)."""
    out = {}
    for rid, spec in all_rules().items():
        out[rid] = part_of(rid, spec["family"])
    return out


# ---------------- GOAL-13: what each recommendation does for the scores ----------------

REC_IMPACT_STATUSES = ("proposed", "approved", "applied", "applied_not_fixed")


def latest_report(site_id: str) -> dict | None:
    """The newest weekly report of a site that holds check rows (seo_checks / geo_checks), or None."""
    from .db import col
    return col("ve_weekly_reports").find_one({"site_id": site_id, "$or": [{"seo_checks": {"$ne": None}}, {"geo_checks": {"$ne": None}}]},
                                             {"seo_checks": 1, "geo_checks": 1, "week_start": 1}, sort=[("week_start", -1)])


def _check_rows(report: dict | None) -> dict:
    """{rule_id: (score, part, check row)} of a weekly report."""
    out = {}
    for score in ("seo", "geo"):
        for part, det in ((report or {}).get(f"{score}_checks") or {}).items():
            for row in (det or {}).get("checks") or []:
                if row.get("rule_id"):
                    out[row["rule_id"]] = (score, part, row)
    return out


def rule_impact(rule_id: str, family: str | None, rows: dict | None = None, week_start=None) -> dict:
    """What passing one rule does for the scores (GOAL-13).

    score / part       the score ("seo" or "geo") and part ("technical", "on_page", "readiness", "content") the rule feeds,
                       from the ruleset mapping (scoring.families and scoring.rules); None when it feeds no score.
    moves_score        False for a rule that is a result (not_scored) or is not mapped: such a rec is flagged, it never
                       raises SEO or GEO by itself.
    points_per_fix     score points one fixed page (or the site check) gains, from the newest weekly report's check row:
                       the rule's points shared over its failing pages. None when no weekly report has checked the rule
                       yet (points_note says why); never estimated.
    points_total       the rule's points in that report (every failing page fixed)."""
    names = cfg().get("part_names") or {}
    part = part_of(rule_id, family)
    if part is None:
        return {"rule_id": rule_id, "score": None, "part": None, "part_name": None, "moves_score": False, "points_per_fix": None,
                "points_total": None, "points_week": None,
                "reason": "This rule is not mapped to a score part in the ruleset, so it does not change SEO or GEO."}
    if part == "not_scored":
        return {"rule_id": rule_id, "score": None, "part": None, "part_name": None, "moves_score": False, "points_per_fix": None,
                "points_total": None, "points_week": None,
                "reason": not_scored_reason(rule_id, family) or "This rule is a result, not a check inside SEO or GEO."}
    score, pname = part.split(".", 1)
    out = {"rule_id": rule_id, "score": score, "part": pname, "part_name": names.get(pname) or pname, "moves_score": True,
           "points_per_fix": None, "points_total": None, "points_week": week_start, "reason": None}
    hit = (rows or {}).get(rule_id)
    if not hit:
        out["points_note"] = "No weekly report has checked this rule yet; points appear after the next weekly report."
        return out
    _, _, row = hit
    if not row.get("checked"):
        out["points_note"] = row.get("reason") or "The newest weekly report could not check this rule."
        return out
    pts = float(row.get("points") or 0)
    out["points_total"] = round(pts, 2)
    out["points_per_fix"] = round(pts / max(1, int(row.get("failing") or 0) or 1), 2) if pts else 0.0
    if not pts:
        out["points_note"] = "The newest weekly report found this check passing; the rec fires on newer crawl data."
    return out


def rec_impact(rec: dict, rows: dict | None = None, week_start=None, rules: dict | None = None) -> dict:
    """score_impact of one recommendation: rule_impact of its rule, or of every rule a merged rec (G05) covers,
    summed. Fields: score, part, part_name (of the rule with the most points), parts [{score, part}], moves_score,
    points_per_fix (sum over the rules that have points; None when none has), points_week, reason (when it moves
    no score), rules [rule_impact per rule]."""
    rules = rules if rules is not None else all_rules()
    rids = list(dict.fromkeys(m.get("rule_id") for m in rec.get("members") or [] if m.get("rule_id"))) or [rec.get("rule_id")]
    per = []
    for rid in rids:
        if not rid:
            continue
        fam = (rules.get(rid) or {}).get("family") or rec.get("family")
        per.append(rule_impact(rid, fam, rows, week_start))
    moving = [x for x in per if x["moves_score"]]
    known = [x["points_per_fix"] for x in moving if x["points_per_fix"] is not None]
    top = max(moving, key=lambda x: (x["points_per_fix"] or 0)) if moving else None
    return {"score": top["score"] if top else None, "part": top["part"] if top else None, "part_name": top["part_name"] if top else None,
            "parts": [{"score": x["score"], "part": x["part"]} for x in moving], "moves_score": bool(moving),
            "points_per_fix": round(sum(known), 2) if known else None, "points_week": week_start if known else None,
            "reason": None if moving else ("; ".join(dict.fromkeys(x["reason"] for x in per if x.get("reason"))) or None),
            "rules": per}


def stamp_recs(site_id: str, report: dict | None = None, now=None) -> dict:
    """Write score_impact on every open recommendation of a site (GOAL-13), from the newest weekly report (or the one
    given). Returns {"updated": n, "no_score": n}. Only changed values are written."""
    from .db import col
    rep = report if report is not None else latest_report(site_id)
    rows, ws = _check_rows(rep), (rep or {}).get("week_start")
    rules = all_rules()
    rc = col("ve_recommendations")
    updated = no_score = 0
    for r in rc.find({"site_id": site_id, "status": {"$in": list(REC_IMPACT_STATUSES)}},
                     {"rule_id": 1, "family": 1, "members": 1, "score_impact": 1, "status": 1}):
        imp = rec_impact(r, rows, ws, rules)
        if not imp["moves_score"]:
            no_score += 1
        if r.get("score_impact") != imp:
            upd = {"score_impact": imp}
            if now is not None:
                upd["score_impact_at"] = now
            rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": upd})
            updated += 1
    return {"updated": updated, "no_score": no_score}
