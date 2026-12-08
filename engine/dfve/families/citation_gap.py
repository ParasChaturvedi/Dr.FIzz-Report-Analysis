"""Citation gap (TODO 5.9): for each prompt in the newest month of AI answer runs
where this site was not cited, which sources the engines cited instead (domain,
URL, which engines), what kind of source won (competitor, directory, review
site, media, forum, wiki, official, social, other), and which fact or format
the engine used from it.

Everything comes from stored data: ve_platform_runs (answer text, cited URLs,
cited source names, brands named), the business profile and the targets. No
page is fetched here. The fact or format is found with fixed text patterns on
the stored answer (price, price range, stats, list, table, definition); when
nothing matches, the finding says so instead of guessing.

The source ranking and classification helpers are also used by the shared rec
enrichment step (families/_enrich.py, TODO 5.10).
"""
from __future__ import annotations

import re
from collections import Counter
from urllib.parse import urlsplit

from . import Skip, finding_from_spec, norm_url, section, _no_dashes

NAME = "citation_gap"
RULE = "citation_gap.prompt_not_cited"
NOT_DETERMINABLE = "not determinable from stored data"


# ---------------- hosts and source types ----------------

def host_of(u: str) -> str:
    h = (urlsplit(u or "").netloc or "").lower().split(":")[0]
    return h[4:] if h.startswith("www.") else h


def bare(h: str) -> str:
    h = re.sub(r"^https?://", "", (h or "").strip().lower()).split("/")[0].split(":")[0]
    return h[4:] if h.startswith("www.") else h


def _match_domain(host: str, domains) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains or [])


def _label(host: str) -> str:
    """Main name of a host: "uk.wise.com" -> "wise", "acme.co.uk" -> "acme"."""
    parts = [p for p in host.split(".") if p]
    if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ("co", "com", "org", "net", "gov", "ac", "edu", "ltd", "plc"):
        return parts[-3]
    return parts[-2] if len(parts) >= 2 else (parts[0] if parts else "")


def _alnum(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def is_own(host: str, own: str) -> bool:
    return bool(own) and (host == own or host.endswith("." + own))


def competitor_index(profile: dict | None) -> tuple[list[str], set[str]]:
    """(competitor domains, competitor name keys) typed by a person in the business profile."""
    domains, names = [], set()
    for c in (profile or {}).get("competitors") or []:
        if not isinstance(c, dict):
            continue
        if c.get("domain"):
            d = bare(str(c["domain"]))
            if d:
                domains.append(d)
        n = _alnum(str(c.get("name") or ""))
        if len(n) >= 3:
            names.add(n)
    return domains, names


def classify(host: str, th: dict, comp: tuple[list[str], set[str]], named_brands: set[str]) -> tuple[str, str]:
    """(source type, basis). Basis says where the type came from, so nothing is a guess dressed as fact."""
    comp_domains, comp_names = comp
    if _match_domain(host, comp_domains):
        return "competitor", "business profile competitor domain"
    if comp_names and _label(host) in comp_names:
        return "competitor", "business profile competitor name"
    if any(host.endswith(sfx) or host == sfx.lstrip(".") for sfx in th.get("official_suffixes") or []) or _match_domain(host, th.get("official_domains")):
        return "official", "official or education domain"
    for kind in ("wiki", "forum", "review", "directory", "media", "social"):
        if _match_domain(host, th.get(f"{kind}_domains")):
            return kind, "known domain list in the ruleset"
    if any(host.startswith(p) for p in th.get("forum_host_prefixes") or []):
        return "forum", "forum or community host name"
    if _label(host) and _label(host) in {_alnum(b) for b in named_brands}:
        return "competitor", "brand named in the AI answer"
    return "other", "not in any list"


# ---------------- runs ----------------

def prompt_index(ctx: dict) -> tuple[dict, dict]:
    """Maps a run to its prompt doc: by ve_prompts _id and by prompt text."""
    by_oid, by_text = {}, {}
    for p in ctx.get("prompts") or []:
        if p.get("_id") is not None:
            by_oid[str(p["_id"])] = p
        if p.get("prompt"):
            by_text[p["prompt"].strip().lower()] = p
    return by_oid, by_text


def prompt_key(run: dict, idx: tuple[dict, dict]) -> tuple[str, dict | None]:
    """(prompt id as targets store it, prompt doc). Falls back to the run's own ids."""
    by_oid, by_text = idx
    p = by_oid.get(str(run.get("prompt_id"))) or by_text.get((run.get("prompt") or "").strip().lower())
    if p:
        return str(p.get("prompt_id") or p["_id"]), p
    return str(run.get("prompt_code") or run.get("prompt_id") or (run.get("prompt") or "")[:80]), None


def merge_engine_runs(runs: list[dict]) -> dict:
    """One record for all of an engine's runs of a prompt this month (spec decision 2: up to 3 a month).
    The newest run gives the base fields; cited URLs, source names and brands are the union over
    runs; the answer is every answered run's text; cited and mentioned are by majority of the
    answered runs (2 of 3), with the counts kept as cited_runs, mentioned_runs and answered_runs."""
    runs = sorted(runs, key=lambda r: (r.get("captured_at") is not None, r.get("captured_at") or 0, r.get("run_number") or 1))
    if len(runs) == 1:
        r = runs[0]
        ans = 1 if (r.get("has_answer") or r.get("answer")) else 0
        return {**r, "cited_runs": int(bool(r.get("cited"))) if ans else 0, "mentioned_runs": int(bool(r.get("mentioned"))) if ans else 0,
                "answered_runs": ans, "run_count": 1}
    base = dict(runs[-1])
    answered = [r for r in runs if r.get("has_answer") or r.get("answer")]

    def union(field):
        out = []
        for r in answered:
            for v in r.get(field) or []:
                if v not in out:
                    out.append(v)
        return out
    c = sum(bool(r.get("cited")) for r in answered)
    m = sum(bool(r.get("mentioned")) for r in answered)
    base.update({
        "cited_urls": union("cited_urls"), "cited_names": union("cited_names"), "brands_named": union("brands_named"),
        "answer": "\n\n".join(r.get("answer") or "" for r in answered if r.get("answer")),
        "has_answer": bool(answered), "cited": c * 2 > len(answered) if answered else False,
        "mentioned": m * 2 > len(answered) if answered else False,
        "cited_runs": c, "mentioned_runs": m, "answered_runs": len(answered), "run_count": len(runs),
    })
    return base


def group_runs(ctx: dict) -> dict:
    """{prompt id: {"prompt": doc or None, "text": str, "runs": [one merged record per engine]}}."""
    idx = prompt_index(ctx)
    out = {}
    for r in ctx.get("platform_runs") or []:
        pid, p = prompt_key(r, idx)
        g = out.setdefault(pid, {"prompt": p, "text": (p or {}).get("prompt") or r.get("prompt") or "", "runs": {}})
        eng = r.get("engine") or "unknown"
        by_num = g["runs"].setdefault(eng, {})
        k = r.get("run_number") or 1  # runs stored before run numbers existed are run 1
        prev = by_num.get(k)
        if prev is None or (r.get("captured_at") and prev.get("captured_at") and r["captured_at"] > prev["captured_at"]):
            by_num[k] = r  # a repeat of one run number (a retried job): the newest wins
    for g in out.values():
        g["runs"] = [merge_engine_runs(list(g["runs"][e].values())) for e in sorted(g["runs"])]
    return out


def rank_sources(runs: list[dict], own: str) -> list[dict]:
    """Cited URLs that are not this site, best first: most engines, then most citations, then URL.
    [{url, domain, engines: [..], citations: n}]."""
    by_url: dict = {}
    for r in runs:
        eng = r.get("engine") or "unknown"
        for u in r.get("cited_urls") or []:
            h = host_of(u)
            if not h or is_own(h, own) or h.endswith("google.com"):
                continue
            s = by_url.setdefault(u, {"url": u, "domain": h, "engines": set(), "citations": 0})
            s["engines"].add(eng)
            s["citations"] += 1
    out = [{**s, "engines": sorted(s["engines"])} for s in by_url.values()]
    out.sort(key=lambda s: (-len(s["engines"]), -s["citations"], s["url"]))
    return out


def rank_domains(sources: list[dict]) -> list[dict]:
    by_dom: dict = {}
    for s in sources:
        d = by_dom.setdefault(s["domain"], {"domain": s["domain"], "engines": set(), "urls": [], "citations": 0})
        d["engines"].update(s["engines"])
        d["urls"].append(s["url"])
        d["citations"] += s["citations"]
    out = [{**d, "engines": sorted(d["engines"])} for d in by_dom.values()]
    out.sort(key=lambda d: (-len(d["engines"]), -d["citations"], d["domain"]))
    return out


def named_brand_keys(runs: list[dict]) -> set[str]:
    return {_alnum(b) for r in runs for b in (r.get("brands_named") or []) if len(_alnum(b)) >= 3}


# ---------------- what won (pattern detection on stored text) ----------------

def _compile(th: dict) -> dict:
    pats = th.get("patterns") or {}
    return {k: re.compile(v, re.I | re.M) for k, v in pats.items()}


def _snip(text: str, m: re.Match, width: int = 60) -> str:
    a, b = max(0, m.start() - width), min(len(text), m.end() + width)
    s = re.sub(r"\s+", " ", text[a:b]).strip()
    return _no_dashes(("..." if a else "") + s + ("..." if b < len(text) else ""))[:180]


def detect(text: str, pats: dict, th: dict) -> dict:
    """{format: [example snippets]} for the formats found in text. Formats: price_range, price, stats, table, list, definition."""
    found: dict = {}
    if not text:
        return found
    for fmt in ("price_range", "price", "stats"):
        p = pats.get(fmt)
        if not p:
            continue
        ex = [_snip(text, m) for m in p.finditer(text)][:3]
        if ex:
            found[fmt] = ex
    if "price_range" in found:
        found.pop("price", None)
    lines = text.splitlines()
    if pats.get("table_row") and sum(1 for ln in lines if pats["table_row"].search(ln)) >= int(th.get("table_min_rows", 2)) \
            and any(pats["table_sep"].search(ln) for ln in lines if pats.get("table_sep")):
        found["table"] = []
    if pats.get("list_item") and sum(1 for ln in lines if pats["list_item"].search(ln)) >= int(th.get("list_min_items", 3)):
        found["list"] = []
    if pats.get("definition"):
        m = pats["definition"].search(text[: int(th.get("definition_window_chars", 400))])
        if m:
            found["definition"] = [_snip(text, m, 40)]
    return found


def _source_lines(answer: str, src: dict, names: list[str]) -> str:
    """The lines of an answer that mention a source (its domain, URL or stored source name)."""
    keys = [src["domain"], src["url"]] + [n for n in names if n and len(n) >= 4]
    keys = [k.lower() for k in keys if k]
    return "\n".join(ln for ln in (answer or "").splitlines() if any(k in ln.lower() for k in keys))


def what_won(runs: list[dict], top: dict, pats: dict, th: dict) -> dict:
    """Fact or format the engines used. Prefers the answer lines that mention the winning source;
    falls back to the whole answers of the engines that cited it. Never fetches anything."""
    cited_runs = [r for r in runs if top["url"] in (r.get("cited_urls") or [])] or runs
    near, whole = {}, {}
    for r in cited_runs:
        names = [n for n in r.get("cited_names") or [] if top["domain"].split(".")[0] in n.lower()]
        lines = _source_lines(r.get("answer") or "", top, names)
        for k, v in detect(lines, pats, th).items():
            near.setdefault(k, []).extend(v)
        for k, v in detect(r.get("answer") or "", pats, th).items():
            whole.setdefault(k, []).extend(v)
    if near:
        return {"basis": "answer lines that mention the winning source", "formats": sorted(near), "examples": _examples(near)}
    if whole:
        return {"basis": "answer text of the engines that cited the winning source (not tied to one line)",
                "formats": sorted(whole), "examples": _examples(whole)}
    return {"basis": NOT_DETERMINABLE, "formats": [], "examples": []}


def _examples(found: dict) -> list[str]:
    out = []
    for k in ("price_range", "price", "stats", "definition"):
        for e in found.get(k) or []:
            if e not in out:
                out.append(e)
    return out[:4]


def describe_won(won: dict, th: dict) -> tuple[str, str]:
    """(what won, what to add) in plain words from the yaml labels."""
    if not won["formats"]:
        return NOT_DETERMINABLE, th["format_fixes"]["none"]
    labels = th.get("format_labels") or {}
    what = ", ".join(labels.get(f, f) for f in won["formats"])
    if won["examples"]:
        what += f' (for example "{won["examples"][0]}")'
    fixes = th.get("format_fixes") or {}
    add = "; ".join(fixes[f] for f in won["formats"] if f in fixes)
    return what, add


# ---------------- family ----------------

def evaluate(ctx: dict):
    th = section(ctx, NAME).get("thresholds") or {}
    runs = ctx.get("platform_runs") or []
    if not runs:
        raise Skip("no AI answer runs yet, so there is no citation data to compare")
    own = bare(ctx.get("host") or (ctx.get("site") or {}).get("host") or "")
    comp = competitor_index(ctx.get("profile"))
    pats = _compile(th)
    targets = {str(t.get("key")): t for t in ctx.get("targets") or [] if t.get("kind") == "prompt"}
    findings, notes, no_sources = [], [], 0
    groups = group_runs(ctx)
    for pid, g in sorted(groups.items()):
        answered = [r for r in g["runs"] if r.get("has_answer") or r.get("answer")]
        if not answered:
            continue
        cited_by = sorted(r["engine"] for r in answered if r.get("cited"))
        missing = [r for r in answered if not r.get("cited")]
        if not missing:
            continue
        sources = rank_sources(missing, own)
        if not sources:
            no_sources += 1
            continue
        doms = rank_domains(sources)
        brands = named_brand_keys(missing)
        top = sources[0]
        top_type, top_basis = classify(top["domain"], th, comp, brands)
        won = what_won(missing, top, pats, th)
        won_text, add = describe_won(won, th)
        tgt = targets.get(pid)
        url = (tgt or {}).get("target_url")
        action = "optimise" if url else "create"
        if not cited_by and len(top["engines"]) >= int(th.get("high_min_engines", 2)):
            severity = "high"
        elif not cited_by:
            severity = "medium"
        else:
            severity = "low"
        query = (tgt or {}).get("source_query") or ((g["prompt"] or {}).get("source_query") or None)
        types = Counter(classify(d["domain"], th, comp, brands)[0] for d in doms)
        metrics = {
            "prompt": g["text"], "prompt_id": pid, "prompt_code": (g["prompt"] or {}).get("code") or missing[0].get("prompt_code"),
            "month_start": ctx.get("platform_runs_month", ctx.get("platform_runs_week")),
            "week_start": ctx.get("platform_runs_week"), "target_url": url, "target_action": action if tgt else None,
            "engines_answered": [r["engine"] for r in answered], "engines_citing_site": cited_by,
            "runs_by_engine": {r["engine"]: {"cited_runs": r.get("cited_runs"), "answered_runs": r.get("answered_runs"),
                                             "label": f"cited in {r.get('cited_runs')} of {r.get('answered_runs')} runs"} for r in answered},
            "engines_not_citing_site": [r["engine"] for r in missing],
            "top_source": {"url": top["url"], "domain": top["domain"], "engines": top["engines"], "type": top_type, "type_basis": top_basis},
            "sources": [{"domain": d["domain"], "type": classify(d["domain"], th, comp, brands)[0], "engines": d["engines"],
                         "engine_count": len(d["engines"]), "urls": d["urls"][:5]} for d in doms[: int(th.get("max_sources", 10))]],
            "source_types": dict(types),
            "per_engine": {r["engine"]: [u for u in (r.get("cited_urls") or []) if not is_own(host_of(u), own)][:10] for r in missing},
            "won": won,
        }
        data_missing = ["targets"] if not tgt else None
        if tgt is None:
            target_text = th["no_target_text"]
        elif url:
            target_text = th["optimise_text"].format(target_url=url)
        else:
            target_text = th["create_text"]
        f = finding_from_spec(
            ctx, NAME, RULE, url, severity=severity, metrics=metrics, query=query, prompt_id=pid, competitor_source=top["url"],
            data_missing=data_missing, prompt=g["text"], missing_count=len(missing), answered_count=len(answered),
            top_domain=top["domain"], top_type=top_type.replace("_", " "), top_engines=len(top["engines"]), top_url=top["url"],
            other_domains=", ".join(d["domain"] for d in doms[1:4]) or "no other source", won=won_text, add=add, target_text=target_text)
        # One rec per prompt: the target page (it lags one geo run) and the winning source change month to month,
        # so they describe the rec but are not its identity (analyze refreshes them on the open rec).
        f["key_ignores"] = ["url", "query", "competitor_source"]
        findings.append(f)
    if no_sources:
        notes.append(f"{no_sources} prompt(s) where this site was not cited had no other cited source to compare.")
    if "targets" in (ctx.get("missing") or []):
        notes.append("No targets yet, so citation gap recommendations have no target page.")
    # A prompt that was not run this month (monthly limit) says nothing about its gap, so open recs
    # are resolved only when every prompt of the set has answers this month.
    idx = prompt_index(ctx)
    set_ids = {str(p.get("prompt_id") or p["_id"]) for p in idx[0].values()}
    not_run = set_ids - set(groups)
    if not_run:
        notes.append(f"{len(not_run)} prompt(s) had no AI answer runs this month, so no citation gap recommendation was resolved.")
        return {"findings": findings, "checked": [], "notes": notes}
    return {"findings": findings, "checked": None, "notes": notes}
