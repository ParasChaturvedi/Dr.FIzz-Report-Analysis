"""C3: ask ChatGPT, Claude, Gemini and Perplexity the site's prompt set (with
web search on, like a real user) through DataForSEO LLM Responses, plus Google
AI Overviews and AI Mode through DataForSEO SERP, and store
each real answer: the sources it cited, the brands it named, and whether this
site was cited or mentioned.

Decision 2: every prompt runs 3 times per engine per week (run_number 1..3) and
is reported as a rate ("cited in 2 of 3 runs"). All 3 runs happen inside the
weekly geo job, one full pass of every prompt and engine per run number, so a
retried or re-run job only fills the run numbers that are still missing. Each
call is a new stateless API request (a fresh, logged-out chat every time).

Cost: every call checks the site's monthly DataForSEO limit first and the real
charge is written to the ledger. How many prompts run this week, and how many
times each, is set by the money left this month (3 runs cost 3 times as much),
so the weekly runs fit inside the limit. When money is short the engine keeps 3
runs on fewer prompts first, and only drops to 2 or 1 run when 3 runs would
leave too few prompts; the note says which happened."""
from __future__ import annotations

import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from . import budget, config, dataforseo
from .db import col

log = logging.getLogger("dfve")

# DoctorFizz engine id -> (DataForSEO engine, model). Measured cost per call (Dec 2026).
ENGINES = {
    "chatgpt": ("chat_gpt", "gpt-6.1-terra", 0.026),
    "claude": ("claude", "claude-sonnet-5-5", 0.049),
    "gemini": ("gemini", "gemini-3.8-flash", 0.033),
    "perplexity": ("perplexity", "sonar", 0.007),
}
# Google's own AI answers, from a live Google results page (DataForSEO SERP).
SERP_ENGINES = {
    "google_aio": ("serp/google/organic/live/advanced", "google-ai-overview", 0.004),
    "google_ai_mode": ("serp/google/ai_mode/live/advanced", "google-ai-mode", 0.004),
}
ALL_ENGINES = {**ENGINES, **SERP_ENGINES}
PER_PROMPT = sum(e[2] for e in ALL_ENGINES.values())  # one run of one prompt on every engine
MIN_PROMPTS = 5
RUNS_PER_WEEK = 3  # spec decision 2

# Session mode (spec decision 3). DataForSEO calls are stateless API requests with no
# account or chat history, so every run is a fresh logged-out session.
SESSION_LLM = "api_logged_out"
SESSION_SERP = "serp_api"
# Location parameter of each DataForSEO LLM Responses endpoint (docs read 2026-12-08):
# ChatGPT, Claude and Perplexity take web_search_country_iso_code; Gemini has none.
LOCATION_PARAM = {"chatgpt": "web_search_country_iso_code", "claude": "web_search_country_iso_code",
                  "perplexity": "web_search_country_iso_code", "gemini": None}
NO_LOCATION_NOTE = "engine API has no location parameter"
STORE_ANSWER_CHARS = 20000  # stored for audit; brands and mentions are read from the full answer


def week_start(d: datetime | None = None) -> datetime:
    d = d or datetime.now(timezone.utc)
    d = d.replace(hour=0, minute=0, second=0, microsecond=0)
    return d - timedelta(days=d.weekday())


def _host(u: str) -> str:
    h = (urlsplit(u or "").netloc or "").lower()
    return h[4:] if h.startswith("www.") else h


def brand_terms(site: dict) -> list[str]:
    host = budget.bare_host(site.get("host") or "")
    label = host.split(".")[0]
    terms = {host, label}
    name = ((site.get("meta") or {}).get("site_name") or "").strip()
    if 3 <= len(name) <= 60:
        terms.add(name)
    # Names a person typed in the business profile (brand, legal, old names) beat anything guessed.
    from . import profile
    terms.update(profile.names(profile.latest(site.get("site_id") or "")))
    return sorted((t for t in terms if len(t) >= 3), key=len, reverse=True)


def plan_this_week(site: dict, total: int) -> tuple[int, int, str | None]:
    """(prompts, runs per prompt, note) that fit in this week's share of the money left this month.
    3 runs per prompt cost 3 times one run. Fewer prompts with 3 runs come first; 2 or 1 run
    only when 3 runs would leave fewer than MIN_PROMPTS prompts. Never silent: any cut has a note."""
    b = budget.get_budget(site.get("host") or "")
    left = max(0.0, float(b["left"]))
    now = datetime.now(timezone.utc)
    nxt = (now.replace(day=28) + timedelta(days=4)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    weeks_left = max(1.0, (nxt - now).days / 7)
    weekly = left / weeks_left
    floor = min(MIN_PROMPTS, total)
    for runs in range(RUNS_PER_WEEK, 0, -1):
        n = min(total, int(weekly // (PER_PROMPT * runs)))
        if n < max(1, floor):
            continue
        if runs == RUNS_PER_WEEK:
            if n >= total:
                return total, runs, None
            return n, runs, (f"{n} of {total} prompts ran this week, {runs} times each on every engine, "
                             f"to stay inside the monthly limit (USD {b['cap']:g}).")
        return n, runs, (f"Only {runs} run{'s' if runs > 1 else ''} per prompt per engine this week instead of {RUNS_PER_WEEK}, "
                         f"on {n} of {total} prompts, to stay inside the monthly limit (USD {b['cap']:g}). "
                         f"Rates from fewer runs are noisier.")
    return 0, 0, (f"Not enough of this month's DataForSEO limit left for AI answer checks (USD {left:.2f} left, about USD "
                  f"{PER_PROMPT:.2f} per prompt per run on {len(ALL_ENGINES)} engines, {RUNS_PER_WEEK} runs a week).")


def prompts_this_week(site: dict, total: int) -> tuple[int, str | None]:
    """How many prompts run this week (see plan_this_week for runs per prompt)."""
    n, _runs, note = plan_this_week(site, total)
    return n, note


def target_location(site: dict) -> dict:
    """The site's main target location: the keyword set's first location, else the business
    profile's main country, else the location of the last DataForSEO ranked keywords pull."""
    from . import profile
    sid = site.get("site_id") or ""
    kw = col("ve_keyword_sets").find_one({"site_id": sid}, {"locations": 1}, sort=[("version", -1)])
    prof = profile.latest(sid)
    dfs = col("ve_dfs_snapshots").find_one({"site_id": sid, "status": "ok", "location_name": {"$ne": None}}, sort=[("created_at", -1)])
    name, source = None, None
    for cand, src in (((kw or {}).get("locations") or [None])[0], "keyword_set"), (profile.main_country(prof), "business_profile"), \
                     ((dfs or {}).get("location_name"), "dataforseo_snapshot"):
        if cand:
            name, source = cand, src
            break
    lang = (dfs or {}).get("language_code") or (profile.language(prof) or "").split("_")[0] or "en"
    return {"location_name": name, "language_code": lang, "source": source, "country_iso": country_iso(name)}


def country_iso(location_name: str | None) -> str | None:
    """ISO 3166 alpha 2 code for a DataForSEO location name ("London,England,United Kingdom" -> "GB")."""
    if not location_name:
        return None
    from .ranks import country_code
    cc = country_code(location_name.split(",")[-1].strip())
    if not cc:
        return None
    return "GB" if cc == "uk" else cc.upper()


HIGHLIGHT = re.compile(r"\[Highlight (start|end)\]")


def _goto_target(u: str) -> str:
    """Google AI Overview links are google.com/goto redirects; keep the real URL when it is readable."""
    from urllib.parse import parse_qs
    if "google.com/goto" not in (u or ""):
        return u
    t = (parse_qs(urlsplit(u).query).get("url") or [""])[0]
    return t if t.startswith("http") else ""


def ask_serp(engine: str, prompt: str, *, host: str, site_id: str, job_id, location_name: str, language_code: str) -> dict:
    ep, model, est = SERP_ENGINES[engine]
    body = {"keyword": prompt[:700], "location_name": location_name, "language_code": language_code}
    if engine == "google_aio":
        body.update(depth=10, load_async_ai_overview=True)
    t = dataforseo.post(ep, body, host=host, site_id=site_id, job_id=job_id, estimate=est)
    res = (t.get("result") or [{}])[0] or {}
    ai = next((i for i in res.get("items") or [] if i.get("type") == "ai_overview"), None)
    urls, names = [], []
    if ai:
        refs = list(ai.get("references") or [])
        for el in ai.get("items") or []:
            refs += el.get("references") or []
        for r in refs:
            u = _goto_target(r.get("url") or "")
            if u and u not in urls:
                urls.append(u)
            d = (r.get("domain") or "").lower()
            if d and d != "google.com" and not any(_host(x) == _host(f"https://{d}/") for x in urls):
                urls.append(f"https://{d}/")
            for n in (r.get("source"), r.get("title")):
                if n and n not in names:
                    names.append(n[:200])
    text = HIGHLIGHT.sub("", (ai or {}).get("markdown") or "").strip()
    return {"engine": engine, "mode": "google_serp", "model": model, "answer": text, "cited_urls": urls[:50],
            "cited_names": names[:60], "has_answer": bool(ai and text), "cost_usd": t.get("cost"), "fan_out_queries": [],
            "session_mode": SESSION_SERP, "location": location_name, "location_code": None, "location_param": "location_name",
            "location_note": None, "language_code": language_code,
            # A Google AI answer is built on Google Search itself; there is no separate web search flag to read.
            "web_search": None, "web_search_evidence": "not applicable: Google AI answer on a search results page",
            "web_search_requested": None}


def web_search_ran(res: dict, urls: list, annotations_seen: bool) -> tuple[bool | None, str]:
    """(did web search run, the response field that says so). DataForSEO returns
    result.web_search; annotations are null when search did not run."""
    ws = res.get("web_search")
    if isinstance(ws, bool):
        return ws, "result.web_search"
    if urls:
        return True, "annotations with source URLs (result.web_search missing)"
    if annotations_seen:
        return True, "annotations list present but empty (result.web_search missing)"
    return None, "no result.web_search flag and no annotations in the response"


def refused_country(ex: Exception) -> bool:
    """True when DataForSEO rejected the request fields (task error 40501 Invalid Field or
    40503 POST Data Is Invalid) or named the country field, so asking again without the
    country is the right fix. Network errors, 40101 and payment errors are not."""
    msg = str(ex).lower()
    return "country" in msg or bool(re.search(r"\b4050[13]\b", msg))


def ask(engine: str, prompt: str, *, host: str, site_id: str, job_id, location: dict | None = None) -> dict:
    se, model, est = ENGINES[engine]
    body = {"user_prompt": prompt, "model_name": model, "web_search": True}
    param = LOCATION_PARAM.get(engine)
    iso = (location or {}).get("country_iso")
    loc = {"location": None, "location_code": None, "location_param": param, "location_note": None}
    if not param:
        loc["location_note"] = NO_LOCATION_NOTE
    elif not iso:
        loc["location_note"] = "no target country known for this site, so the run has no location" if not (location or {}).get("location_name") \
            else f"no ISO country code known for {location['location_name']}, so the run has no location"
    else:
        body[param] = iso
    try:
        t = dataforseo.post(f"ai_optimization/{se}/llm_responses/live", body, host=host, site_id=site_id, job_id=job_id, estimate=est)
        if param and iso:
            loc.update(location=location.get("location_name"), location_code=iso)
    except dataforseo.DfsError as ex:
        if not (param and iso) or not refused_country(ex):
            raise  # a timeout or another error is not a refused country: never relabel it
        # The country code was refused (Claude takes only some countries): ask again without it, and say so.
        body.pop(param, None)
        t = dataforseo.post(f"ai_optimization/{se}/llm_responses/live", body, host=host, site_id=site_id, job_id=job_id, estimate=est)
        loc["location_note"] = f"DataForSEO refused country {iso} for this engine ({str(ex)[:120]}), so the run has no location"
    res = (t.get("result") or [{}])[0] or {}
    text, urls, seen = [], [], False
    for it in res.get("items") or []:
        if it.get("type") == "reasoning":
            continue
        for s in it.get("sections") or []:
            if s.get("text"):
                text.append(s["text"])
            if s.get("annotations") is not None:
                seen = True
            for a in s.get("annotations") or []:
                u = a.get("direct_url") or a.get("url")  # Gemini: url is a Vertex AI redirect, direct_url the source
                if u and u not in urls:
                    urls.append(u)
    answer = "\n".join(text).strip()
    ws, evidence = web_search_ran(res, urls, seen)
    return {"engine": engine, "mode": "web_search", "model": res.get("model_name") or model, "answer": answer,
            "cited_urls": urls[:50], "cited_names": [], "has_answer": bool(answer), "cost_usd": t.get("cost"), "fan_out_queries": (res.get("fan_out_queries") or [])[:10],
            "session_mode": SESSION_LLM, **loc, "language_code": None,
            "web_search": ws, "web_search_evidence": evidence, "web_search_requested": True,
            "search_results_count": len(res["search_results"]) if isinstance(res.get("search_results"), list) else None}


MAX_BRANDS = 60
BATCH_ANSWERS = 10
BATCH_CHARS = 120000


def _batches(answers: list[str]) -> list[list[int]]:
    """Index batches of at most BATCH_ANSWERS answers and about BATCH_CHARS characters (one long answer gets its own)."""
    out, cur, size = [], [], 0
    for i, a in enumerate(answers):
        if cur and (len(cur) >= BATCH_ANSWERS or size + len(a) > BATCH_CHARS):
            out.append(cur)
            cur, size = [], 0
        cur.append(i)
        size += len(a)
    if cur:
        out.append(cur)
    return out


def extract_brands_status(answers: list[str]) -> tuple[list[list[str]], list[str]]:
    """(brands per answer, status per answer). Reads the whole answer text. Status is
    "ok", "failed" (the Claude call or its JSON failed) or "not_run" (no Claude key),
    so an empty list is never mistaken for "no brands named"."""
    out = [[] for _ in answers]
    status = ["not_run" for _ in answers]
    if not config.ANTHROPIC_API_KEY or not answers:
        return out, status
    import anthropic
    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    for idx in _batches(answers):
        payload = [{"i": i, "answer": answers[i]} for i in idx]
        prompt = ("For each AI answer below, list the business, product, agency, platform or person names it recommends or names as options, "
                  "in the order they appear, reading the whole answer. Exclude publishers that are only cited as sources, and generic words. "
                  'Answer with JSON only: [{"i":0,"brands":["..."]}]\n\n' + json.dumps(payload, ensure_ascii=False))
        try:
            msg = client.messages.create(model=config.EXTRACT_MODEL, max_tokens=8000, messages=[{"role": "user", "content": prompt}])
            text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
            got = set()
            for d in json.loads(re.search(r"\[.*\]", text, re.S).group(0)):
                if isinstance(d.get("i"), int) and d["i"] in idx:
                    out[d["i"]] = [str(b)[:80] for b in (d.get("brands") or [])][:MAX_BRANDS]
                    got.add(d["i"])
            for i in idx:
                status[i] = "ok" if i in got else "failed"
        except Exception as e:  # noqa: BLE001 - that batch is marked failed; cited/mentioned do not depend on it
            log.warning("brand extraction batch at %s failed: %s", idx[0], type(e).__name__)
            for i in idx:
                status[i] = "failed"
    return out, status


def extract_brands(answers: list[str]) -> list[list[str]]:
    """Business and brand names each answer recommends, in order (Claude, whole answers)."""
    return extract_brands_status(answers)[0]


def competitor_patterns(site: dict) -> list[tuple[str, re.Pattern]]:
    """[(competitor name, regex)] for the competitors in the business profile: name, domain and
    domain label, whole words only."""
    from . import profile
    out = []
    for c in profile.competitors(profile.latest(site.get("site_id") or "")):
        dom = budget.bare_host(c.get("domain") or "")
        name = c.get("name") or c.get("domain") or ""  # same label measure.py uses for tracked competitors
        terms = {t.strip() for t in (c.get("name"), dom, dom.split(".")[0] if dom else None) if t and len(t.strip()) >= 3}
        if name and terms:
            rx = re.compile(r"(?<![\w])(?:" + "|".join(re.escape(t) for t in sorted(terms, key=len, reverse=True)) + r")(?![\w])", re.I)
            out.append((name, rx))
    return out


def run(site: dict, prompt_set_version: int, job_id, progress=None) -> dict:
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    prompts = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": prompt_set_version}).sort("code", 1))
    if not prompts:
        return {"status": "skipped", "note": "No prompt set yet."}
    if not dataforseo.configured():
        return {"status": "skipped", "note": "DataForSEO is not set up on the engine."}
    ws = week_start()
    # Matched by prompt text, so a prompt kept through a hand edit is not asked twice in one week.
    # Runs stored before run numbers existed count as run 1.
    done: dict = {}
    for r in col("ve_platform_runs").find({"site_id": site_id, "week_start": ws}, {"prompt": 1, "engine": 1, "run_number": 1}):
        done.setdefault(((r.get("prompt") or "").lower(), r["engine"]), set()).add(r.get("run_number") or 1)
    n, runs_planned, note = plan_this_week(site, len(prompts))
    tloc = target_location(site)
    serp_loc, serp_lang = tloc["location_name"], tloc["language_code"]
    engines = list(ENGINES) + (list(SERP_ENGINES) if serp_loc else [])
    if not serp_loc:
        note = " ".join(x for x in [note, "Google AI Overviews and AI Mode were skipped: no search location is known for this site yet."] if x)
    # One full pass per run number, so a cap hit part way still leaves run 1 on every prompt.
    todo = [(p, e, k) for k in range(1, runs_planned + 1) for p in prompts[:n] for e in engines
            if k not in done.get((p["prompt"].lower(), e), set())]
    if not todo:
        return {"status": "ok", "runs": 0, "prompts": n, "runs_per_prompt": runs_planned, "note": note or "This week's runs are already done."}
    terms = brand_terms(site)
    brand_re = re.compile("|".join(re.escape(t) for t in terms), re.I) if terms else None
    comp_res = competitor_patterns(site)

    results, errors = [], []

    def one(pe):
        p, e, k = pe
        for attempt in (1, 2):
            try:
                if e in SERP_ENGINES:
                    return p, k, ask_serp(e, p["prompt"], host=host, site_id=site_id, job_id=job_id, location_name=serp_loc, language_code=serp_lang)
                return p, k, ask(e, p["prompt"], host=host, site_id=site_id, job_id=job_id, location=tloc)
            except budget.CapReached as ex:
                errors.append(str(ex))
                break
            except dataforseo.DfsError as ex:
                if attempt == 2 or "40101" not in str(ex):  # 40101 = DataForSEO's search engine hiccup, worth one retry
                    errors.append(f"{e}: {ex}")
                    break
        return p, k, None

    with ThreadPoolExecutor(max_workers=4) as pool:
        for i, (p, k, r) in enumerate(pool.map(one, todo)):
            if r:
                results.append((p, k, r))
            if progress and i % 8 == 0:
                progress("ai_answers", f"{i + 1} of {len(todo)} AI answers")

    answered = [i for i, (_, _, r) in enumerate(results) if r["answer"]]
    got, got_status = extract_brands_status([results[i][2]["answer"] for i in answered])
    brands = [[] for _ in results]
    bstatus = ["no_answer" for _ in results]
    for i, b, st in zip(answered, got, got_status):
        brands[i], bstatus[i] = b, st
    now = datetime.now(timezone.utc)
    docs = []
    for (p, k, r), named, bst in zip(results, brands, bstatus):
        domains = sorted({_host(u) for u in r["cited_urls"] if _host(u)})
        mentioned = bool(brand_re and brand_re.search(r["answer"]))
        cited = any(d == host or d.endswith("." + host) for d in domains) or bool(
            brand_re and any(brand_re.search(x) for x in r.get("cited_names") or []))
        pos = None
        if mentioned:
            pos = next((i + 1 for i, b in enumerate(named) if brand_re.search(b)), None)
        docs.append({
            "site_id": site_id, "prompt_set_version": prompt_set_version, "prompt_id": p["_id"], "prompt_code": p.get("code"),
            "prompt": p["prompt"], "campaign": p.get("campaign"), "engine": r["engine"], "mode": r["mode"], "model": r["model"],
            "run_number": k, "runs_planned": runs_planned, "session_mode": r.get("session_mode"),
            "location": r.get("location"), "location_code": r.get("location_code"), "location_param": r.get("location_param"),
            "location_note": r.get("location_note"), "location_source": tloc["source"] if r.get("location") else None,
            "language_code": r.get("language_code"),
            "web_search": r.get("web_search"), "web_search_evidence": r.get("web_search_evidence"),
            "web_search_requested": r.get("web_search_requested"), "search_results_count": r.get("search_results_count"),
            "captured_at": now, "week_start": ws, "cited_urls": r["cited_urls"], "cited_domains": domains,
            "cited": cited, "cited_names": r.get("cited_names") or [], "has_answer": r["has_answer"], "mentioned": mentioned, "our_position": pos,
            "brands_named": named, "brands_status": bst,
            "competitors_mentioned": [name for name, rx in comp_res if rx.search(r["answer"])],
            "answer": r["answer"][:STORE_ANSWER_CHARS], "answer_chars": len(r["answer"]), "answer_truncated": len(r["answer"]) > STORE_ANSWER_CHARS,
            "fan_out_queries": r["fan_out_queries"], "cost_usd": r["cost_usd"],
            "source": "dataforseo_serp" if r["engine"] in SERP_ENGINES else "dataforseo_llm_responses",
        })
    if docs:
        col("ve_platform_runs").insert_many(docs)
    return {"status": "ok" if docs else "error", "runs": len(docs), "prompts": n, "runs_per_prompt": runs_planned, "note": note,
            "errors": sorted(set(errors))[:5], "cited": sum(d["cited"] for d in docs), "mentioned": sum(d["mentioned"] for d in docs)}
