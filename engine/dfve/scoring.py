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
points (per failing rule) = score points the site gains when that rule passes."""
from __future__ import annotations

import hashlib
import json
import re

from . import ruleset

PAGE_COUNT_FETCHED = {"page.unreachable", "page.http_error", "page.sitemap_redirect"}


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


def exceptions_of(recs) -> dict:
    """{(rule_id, norm_url): {status, reason, evidence_hash, decided_at}} for the accepted exceptions among recs."""
    out = {}
    for r in recs:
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
                out[rid] = {"family": r["family"], "priority": r.get("priority") or 3, "name": r.get("name") or rid, "rule_family": None}
    for fname, fam in (data.get("families") or {}).items():
        for rid, r in ((fam or {}).get("rules") or {}).items():
            if isinstance(r, dict) and r.get("family"):
                out[rid] = {"family": r["family"], "priority": r.get("priority") or 3, "name": r.get("name") or rid, "rule_family": fname}
    return out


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
            crawled_urls: set | None = None) -> dict:
    """Both scores from one crawl. exceptions: {(rule_id, norm_url): {status, reason, evidence_hash, decided_at}};
    fresh: data sources with a snapshot inside their freshness window ({"gsc", "bing", "ga4"});
    crawled_urls: normalised URLs the crawl fetched (empty or None: no filter)."""
    c = cfg()
    fresh = fresh or set()
    exceptions = exceptions or {}
    rules = all_rules()
    site_rules = set(c.get("site_rules") or [])
    outside = c.get("outside_urls") or []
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
               "checked": False, "reason": None, "failing": 0, "denominator": None, "pass_share": None, "excepted": 0, "points": 0.0}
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
                                 "points_per_fix": round(r["points"] / r["failing"], 2) if r["failing"] else r["points"]})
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


def mapping_report() -> dict:
    """Every family and rule with the part it feeds (for the tests and the docs)."""
    out = {}
    for rid, spec in all_rules().items():
        out[rid] = part_of(rid, spec["family"])
    return out
