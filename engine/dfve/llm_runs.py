"""C3: ask ChatGPT, Claude, Gemini and Perplexity the site's prompt set (with
web search on, like a real user) through DataForSEO LLM Responses, plus Google
AI Overviews and AI Mode through DataForSEO SERP, and store
each real answer: the sources it cited, the brands it named, and whether this
site was cited or mentioned.

Decision 2, as changed by the owner on 2026-12-08: every prompt runs 3 times per
engine per calendar MONTH (UTC), not per week, so the runs fit the USD 10 per
site per month DataForSEO limit. Each stored run carries run_number 1..3 and
month_start (week_start is kept for history). The weekly geo job starts at most
one new pass per week: run 1 in the month's first geo job, run 2 at least
PASS_GAP later, run 3 a week after that; later geo jobs of the month make no AI
calls and every reader uses the month's runs cached in the database. A retried
job in the same week only fills the (prompt, engine, run_number) rows still
missing from the current pass. Each call is a new stateless API request (a
fresh, logged-out chat every time).

Cost: the month's prompt list is planned once, at run 1, and stored in
ve_llm_month_plans; runs 2 and 3 reuse that list. It is sized so that all the
month's passes fit in the money left for AI runs: the money left this month,
after LLM Mentions (run first in the geo job) and after a reserve for the month's
single analysis DataForSEO pull when it has not happened yet (see other_monthly_usd).
Fewer prompts with 3 runs come first; only when that would leave fewer than
MIN_PROMPTS prompts does the plan drop to 2 or 1 run, and the note says so.
Every call still checks the monthly limit first and the real charge is written
to the ledger."""
from __future__ import annotations

import json
import logging
import re
import math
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
RUNS_PER_MONTH = 3  # spec decision 2, per calendar month (owner decision 2026-12-08)
PASS_GAP = timedelta(days=6)  # a new pass starts at most once a week (weekly geo job, a day of slack)
MONTH_PLANS = "ve_llm_month_plans"
# Floor for the month's single analysis DataForSEO pull outside the AI checks (USD), pulled once a month
# since the owner decision of 2026-12-08: ranked keywords (limit 300: about 0.011 + 0.00011 x 300 = 0.044),
# keyword ideas for the shortlist (limit 200: about 0.03) and keyword overview for keywords still missing
# metrics, about 0.01 to 0.02 per location for up to 3 locations (about 0.06). About 0.13; 0.15 leaves slack.
OTHER_MONTHLY_FLOOR_USD = 0.15
RANKED_ENDPOINT = "dataforseo_labs/google/ranked_keywords/live"
ANALYSIS_ENDPOINT_PREFIXES = ("dataforseo_labs/",)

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


def _now() -> datetime:
    return datetime.now(timezone.utc)


def week_start(d: datetime | None = None) -> datetime:
    d = d or _now()
    d = d.replace(hour=0, minute=0, second=0, microsecond=0)
    return d - timedelta(days=d.weekday())


def month_start(d: datetime | None = None) -> datetime:
    """First instant of the calendar month (UTC): the AI run period."""
    return budget.month_start(d or _now())


def next_month_start(d: datetime | None = None) -> datetime:
    m = month_start(d)
    return (m + timedelta(days=32)).replace(day=1)


def month_label(m: datetime | None) -> str | None:
    return f"{m.year:04d}-{m.month:02d}" if m else None


def month_query(m: datetime) -> dict:
    """Mongo filter for the AI runs of the month starting at m. Runs stored before month_start
    existed count by captured_at when they carry a week_start (UI spot checks carry neither)."""
    m = month_start(m)
    return {"$or": [{"month_start": m},
                    {"month_start": {"$exists": False}, "week_start": {"$ne": None},
                     "captured_at": {"$gte": m, "$lt": next_month_start(m)}}]}


def run_month(r: dict) -> datetime | None:
    """The month a stored run belongs to (month_start, else its captured_at for older runs)."""
    if r.get("month_start"):
        m = r["month_start"]
    elif r.get("week_start") and r.get("captured_at"):
        m = r["captured_at"]
    else:
        return None
    if m.tzinfo is None:
        m = m.replace(tzinfo=timezone.utc)
    return month_start(m)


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


def other_monthly_usd(host: str, now: datetime | None = None) -> tuple[float, str]:
    """(USD, how it was worked out): money kept back for this month's single analysis DataForSEO pull
    (ranked keywords, keyword ideas and keyword overview). Since the owner decision of 2026-12-08 these are
    pulled once a month and reused, so once this month's ranked keywords pull is in the ledger the reserve
    is 0. Before it, the reserve is the most a recent month spent on them (ledger), never less than
    OTHER_MONTHLY_FLOOR_USD."""
    now = now or _now()
    h = budget.bare_host(host)
    ms = month_start(now)
    if col("ve_cost_ledger").find_one({"host": h, "provider": "dataforseo", "endpoint": RANKED_ENDPOINT,
                                       "at": {"$gte": ms, "$lt": next_month_start(ms)}}, {"_id": 1}):
        return 0.0, "this month's analysis DataForSEO data is already pulled (it is reused for the rest of the month)"
    prev = month_start(ms - timedelta(days=1))
    rows = col("ve_cost_ledger").find({"host": h, "provider": "dataforseo", "at": {"$gte": prev, "$lt": ms}}, {"usd": 1, "endpoint": 1})
    seen = round(sum(float(r.get("usd") or 0) for r in rows if str(r.get("endpoint") or "").startswith(ANALYSIS_ENDPOINT_PREFIXES)), 4)
    if seen > OTHER_MONTHLY_FLOOR_USD:
        return seen, f"what last month's analysis DataForSEO pull cost (USD {seen:.2f}, from the ledger)"
    return OTHER_MONTHLY_FLOOR_USD, (f"the estimate for this month's analysis DataForSEO pull (USD {OTHER_MONTHLY_FLOOR_USD:.2f}: ranked "
                                     f"keywords, keyword ideas and keyword overview), not pulled yet this month")


def passes_possible(now: datetime) -> int:
    """How many weekly passes (PASS_GAP apart) still fit in this month, at most RUNS_PER_MONTH."""
    days = (next_month_start(now) - now).total_seconds() / 86400
    return max(1, min(RUNS_PER_MONTH, math.ceil(days / 7)))


def plan_month(site: dict, total: int, *, per_prompt: float | None = None, now: datetime | None = None) -> dict:
    """{prompts, runs, note, budget}: how many prompts run this month and how many passes, sized so
    every pass fits in the money left for AI runs. Money left for AI runs = money left this month
    (LLM Mentions already paid, they run first) minus a reserve for the month's analysis DataForSEO
    pull when it is not in the ledger yet (0 once it is). Fewer prompts with all passes come first; fewer passes only
    when that would leave fewer than MIN_PROMPTS prompts. Never silent: any cut has a note."""
    now = now or _now()
    per_prompt = per_prompt or PER_PROMPT
    b = budget.get_budget(site.get("host") or "")
    left = max(0.0, float(b["left"]))
    reserve, basis = other_monthly_usd(site.get("host") or "", now)
    reserve = round(reserve, 4)
    for_ai = max(0.0, left - reserve)
    money = {"left": round(left, 4), "cap": b["cap"], "other_monthly_usd": reserve, "other_monthly_basis": basis,
             "reserve_other_usd": reserve, "left_for_ai": round(for_ai, 4), "per_prompt_usd": round(per_prompt, 4)}
    reserve_txt = (f"USD {reserve:.2f} kept for this month's analysis DataForSEO pull" if reserve
                   else "nothing kept back: this month's analysis DataForSEO pull is done")
    target = passes_possible(now)
    floor = max(1, min(MIN_PROMPTS, total))
    for runs in range(target, 0, -1):
        n = min(total, int(for_ai // (per_prompt * runs)))
        if n < floor:
            continue
        bits = []
        if runs < RUNS_PER_MONTH and target < RUNS_PER_MONTH and runs == target:
            bits.append(f"Only {runs} run{'s' if runs > 1 else ''} per prompt per engine this month instead of {RUNS_PER_MONTH}: "
                        f"the month ends before {RUNS_PER_MONTH} weekly passes fit.")
        elif runs < target:
            bits.append(f"Only {runs} run{'s' if runs > 1 else ''} per prompt per engine this month instead of {target}, on {n} of {total} prompts, "
                        f"to stay inside the monthly limit (USD {b['cap']:g}, {reserve_txt}). Rates from fewer runs are noisier.")
        if n < total and runs == target:
            bits.append(f"{n} of {total} prompts run this month, {runs} time{'s' if runs > 1 else ''} each on every engine, "
                        f"to stay inside the monthly limit (USD {b['cap']:g}, {reserve_txt}).")
        return {"prompts": n, "runs": runs, "note": " ".join(bits) or None, "budget": money}
    return {"prompts": 0, "runs": 0, "budget": money,
            "note": (f"Not enough of this month's DataForSEO limit left for AI answer checks (USD {left:.2f} left, {reserve_txt}, about USD "
                     f"{per_prompt:.2f} per prompt per run on every engine, {RUNS_PER_MONTH} runs a month).")}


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
            from . import paid_cache
            paid_cache.record_claude(msg, config.EXTRACT_MODEL, "brand_extraction")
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


def ai_cost_ratio(host: str, now: datetime | None = None, since: datetime | None = None) -> float:
    """How far real AI run charges (ledger, this month unless `since` is given) ran above their
    estimates; at least 1."""
    est_by_ep = {**{f"ai_optimization/{v[0]}/llm_responses/live": v[2] for v in ENGINES.values()},
                 **{v[0]: v[2] for v in SERP_ENGINES.values()}}
    real = est = 0.0
    for r in col("ve_cost_ledger").find({"host": budget.bare_host(host), "provider": "dataforseo",
                                         "at": {"$gte": since or month_start(now)}}, {"usd": 1, "endpoint": 1}):
        e = est_by_ep.get(r.get("endpoint"))
        if e:
            real += float(r.get("usd") or 0)
            est += e
    return max(1.0, real / est) if est else 1.0


def fit_pass(site: dict, todo: list, k: int, now: datetime | None = None) -> tuple[list, str | None]:
    """(todo, note): this pass trimmed to whole prompts, in plan order, so it never spends the
    reserve kept for the month's analysis DataForSEO pull (0 once it is done). The plan was
    sized on estimates; each call is priced here at its estimate times ai_cost_ratio, so real
    charges above the estimates cut the pass instead of the monthly analysis pull."""
    if not todo:
        return todo, None
    now = now or _now()
    host = site.get("host") or ""
    reserve, _ = other_monthly_usd(host, now)
    room = float(budget.get_budget(host)["left"]) - reserve
    ratio = ai_cost_ratio(host, now)
    groups: dict = {}
    for t in todo:
        groups.setdefault(t[0]["_id"], []).append(t)
    keep, spend = [], 0.0
    for rows in groups.values():
        c = sum(ALL_ENGINES[e][2] for _, e, _ in rows) * ratio
        if spend + c > room + 1e-9:
            break
        keep += rows
        spend += c
    if len(keep) == len(todo):
        return todo, None
    kept = len({t[0]["_id"] for t in keep})
    return keep, (f"Run {k} asked {kept} of {len(groups)} prompts: the rest would have used the USD {reserve:.2f} kept for "
                  f"this month's analysis DataForSEO pull"
                  + (f" (real AI charges this month ran {ratio:.2f} times the estimates)." if ratio > 1.001 else "."))


def month_plan(site: dict, prompt_set_version: int, prompts: list[dict], engines: list[str], now: datetime | None = None) -> dict:
    """This month's stored plan for the prompt set (ve_llm_month_plans), made at run 1 and then kept,
    so runs 2 and 3 ask the same prompts. A plan with no prompts and no pass yet is worked out again
    (the limit may have been raised)."""
    now = now or _now()
    ms = month_start(now)
    q = {"site_id": site["site_id"], "month_start": ms, "prompt_set_version": prompt_set_version}
    plan = col(MONTH_PLANS).find_one(q)
    if plan and (plan.get("prompt_ids") or plan.get("passes")):
        return plan
    # Priced at the estimates times how far real charges ran above them over the last 5 weeks.
    ratio = ai_cost_ratio(site.get("host") or "", now, since=now - timedelta(days=35))
    pm = plan_month(site, len(prompts), per_prompt=sum(ALL_ENGINES[e][2] for e in engines) * ratio, now=now)
    chosen = prompts[:pm["prompts"]]
    doc = {"month": month_label(ms), "prompt_ids": [p["_id"] for p in chosen], "prompt_codes": [p.get("code") for p in chosen],
           "prompts_total": len(prompts), "runs_planned": pm["runs"], "engines": engines, "note": pm["note"], "budget": pm["budget"],
           "passes": [], "created_at": now}
    col(MONTH_PLANS).update_one(q, {"$set": doc}, upsert=True)
    return col(MONTH_PLANS).find_one(q)


def run(site: dict, prompt_set_version: int, job_id, progress=None) -> dict:
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    prompts = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": prompt_set_version}).sort("code", 1))
    if not prompts:
        return {"status": "skipped", "note": "No prompt set yet."}
    if not dataforseo.configured():
        return {"status": "skipped", "note": "DataForSEO is not set up on the engine."}
    now = _now()
    ws, ms = week_start(now), month_start(now)
    tloc = target_location(site)
    serp_loc, serp_lang = tloc["location_name"], tloc["language_code"]
    engines = list(ENGINES) + (list(SERP_ENGINES) if serp_loc else [])
    plan = month_plan(site, prompt_set_version, prompts, engines, now)
    # Runs 2 and 3 ask only the engines run 1 was sized for (a search location found mid month
    # would otherwise add Google AI engines the month's money was not planned for).
    engines = [e for e in engines if e in (plan.get("engines") or engines)]
    note = plan.get("note")
    if not serp_loc:
        note = " ".join(x for x in [note, "Google AI Overviews and AI Mode were skipped: no search location is known for this site yet."] if x)
    by_id = {p["_id"]: p for p in prompts}
    planned = [by_id[i] for i in plan.get("prompt_ids") or [] if i in by_id]
    n, runs_planned = len(planned), int(plan.get("runs_planned") or 0)
    texts = {p["prompt"].lower() for p in planned}
    # This month's stored runs, matched by prompt text, so a prompt kept through a hand edit is not
    # asked twice in one month. Runs stored before run numbers existed count as run 1.
    done: dict = {}
    last_seen = None
    for r in col("ve_platform_runs").find({"site_id": site_id, "engine": {"$in": list(ALL_ENGINES)}, **month_query(ms)},
                                          {"prompt": 1, "engine": 1, "run_number": 1, "captured_at": 1}):
        t = (r.get("prompt") or "").lower()
        done.setdefault((t, r["engine"]), set()).add(r.get("run_number") or 1)
        if t in texts and r.get("captured_at"):
            c = r["captured_at"] if r["captured_at"].tzinfo else r["captured_at"].replace(tzinfo=timezone.utc)
            last_seen = max(last_seen or c, c)
    passes_done = max((k for (t, e), ks in done.items() if t in texts and e in engines for k in ks), default=0)
    # One new pass a week: run 1 in the month's first geo job, run 2 at least PASS_GAP later, then run 3.
    # Inside the gap, a retried or re-run job only fills the current pass.
    passes = plan.get("passes") or []
    last_start = passes[-1]["started_at"] if passes else last_seen
    if last_start is not None and last_start.tzinfo is None:
        last_start = last_start.replace(tzinfo=timezone.utc)
    same_week = last_start is not None and now - last_start < PASS_GAP
    k = (passes[-1]["run_number"] if passes else passes_done) if same_week else passes_done + 1
    period = {"month_start": ms, "period": month_label(ms), "passes_done": passes_done, "runs_planned": runs_planned}
    if not n or not runs_planned:
        return {"status": "ok", "runs": 0, "prompts": 0, "runs_per_prompt": runs_planned, "cached": False, **period,
                "note": note or "No prompts fit this month's AI run budget."}
    todo = [(p, e, k) for p in planned for e in engines if k not in done.get((p["prompt"].lower(), e), set())] if 1 <= k <= runs_planned else []
    if k > runs_planned or (not todo and k == runs_planned):
        log.info("site %s: month's %s runs done, using cached data", site_id, runs_planned)
        return {"status": "ok", "runs": 0, "prompts": n, "runs_per_prompt": runs_planned, "cached": True, **period,
                "note": f"This month's {runs_planned} run{'s' if runs_planned != 1 else ''} per prompt are done, so no AI engine was asked again; "
                        f"the reports use this month's runs cached in the database until {next_month_start(now).date().isoformat()}."}
    if not todo:
        nxt = (last_start + PASS_GAP).date().isoformat() if last_start else None
        return {"status": "ok", "runs": 0, "prompts": n, "runs_per_prompt": runs_planned, "cached": True, **period,
                "note": f"Run {k} of {runs_planned} for this month is already done, so no AI engine was asked again; run {k + 1} starts "
                        f"with the weekly geo job" + (f" from {nxt}." if nxt else ".")}
    todo, fit_note = fit_pass(site, todo, k, now)
    if fit_note:
        note = " ".join(x for x in [note, fit_note] if x)
    if not todo:
        return {"status": "ok", "runs": 0, "prompts": n, "runs_per_prompt": runs_planned, "cached": False, **period, "note": note}
    if not same_week:
        col(MONTH_PLANS).update_one({"_id": plan["_id"]}, {"$push": {"passes": {"run_number": k, "started_at": now}}})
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
    now = _now()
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
            "captured_at": now, "week_start": ws, "month_start": ms, "cited_urls": r["cited_urls"], "cited_domains": domains,
            "cited": cited, "cited_names": r.get("cited_names") or [], "has_answer": r["has_answer"], "mentioned": mentioned, "our_position": pos,
            "brands_named": named, "brands_status": bst,
            "competitors_mentioned": [name for name, rx in comp_res if rx.search(r["answer"])],
            "answer": r["answer"][:STORE_ANSWER_CHARS], "answer_chars": len(r["answer"]), "answer_truncated": len(r["answer"]) > STORE_ANSWER_CHARS,
            "fan_out_queries": r["fan_out_queries"], "cost_usd": r["cost_usd"],
            "source": "dataforseo_serp" if r["engine"] in SERP_ENGINES else "dataforseo_llm_responses",
        })
    if docs:
        col("ve_platform_runs").insert_many(docs)
    period["passes_done"] = max(passes_done, k if docs else 0)
    return {"status": "ok" if docs else "error", "runs": len(docs), "prompts": n, "runs_per_prompt": runs_planned, "note": note,
            "run_number": k, "cached": False, **period,
            "errors": sorted(set(errors))[:5], "cited": sum(d["cited"] for d in docs), "mentioned": sum(d["mentioned"] for d in docs)}
