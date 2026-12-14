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
to the ledger.

VPS route, owner decision 2026-12-09: the FULL prompt set runs 3 times a month. Engines the
VPS browser collector runs (vps_runs: Google AI Overviews, Gemini and Claude by default, and
ChatGPT and Perplexity once the report worker has a residential proxy for them) are asked
there on every prompt, with no DataForSEO cost. Only the other engines (ChatGPT, Perplexity
and Google AI Mode by default) use DataForSEO, and only they are sized to the money left
(rotating which prompts they cover each month, "N of M"). The month plan keeps a per engine
plan (engine_plan: via, prompts, runs). Every stored run carries via ("vps" or "dataforseo").
A VPS run that fails (blocked, captcha, timeout, lock busy, bad output) is stored with
status "failed", has_answer False and the reason, so it is never read as "not cited", and the
plan note says how many prompts each engine really measured ("48 of 50")."""
from __future__ import annotations

import json
import logging
import re
import math
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from . import budget, config, cost_events, dataforseo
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
    """Broad brand words, used to keep branded queries out of the keyword shortlist and the prompt set
    (excluding too much there is harmless). Never used to decide whether an AI answer mentions the site:
    that is match_terms (ENG-02)."""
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


# Domain labels that are ordinary words: as a bare word they match answers that never mean the site
# ("best", "digital", "care"), so they only count as a brand when a person typed them as a profile name.
COMMON_LABELS = frozenset("""
the best top home shop store online digital agency media group global world web site sites news blog tech design marketing
service services solutions studio care health clinic travel food money finance legal law app apps cloud data smart star first
prime royal green blue red gold golden one pro plus hub zone point center centre city house life live love club team work works
labs lab info help support direct express social seo consulting consultants partners school academy education learn doctor
dental hotel homes realty energy power water auto cars bank pay market mart land network systems software creative print photo
video music art style fashion beauty fitness sport sports kids baby pet pets garden build builders construction india usa
""".split())
MIN_LABEL = 4


def match_terms(site: dict) -> list[str]:
    """Words that mean this site in an AI answer (ENG-02): the bare host, the business profile's names
    (brand, legal and old names a person typed), and the domain label only when it has at least MIN_LABEL
    characters and is not an ordinary word (a label equal to a profile name always counts). The site_name
    the plugin reports is not used: it is often a tagline or a generic word nobody typed as the brand."""
    from . import profile
    host = budget.bare_host(site.get("host") or "")
    names = {n.strip() for n in profile.names(profile.latest(site.get("site_id") or "")) if n and len(n.strip()) >= 3}
    terms = set(names)
    if host:
        terms.add(host)
        label = host.split(".")[0]
        if label.lower() in {n.lower() for n in names} or (len(label) >= MIN_LABEL and label.lower() not in COMMON_LABELS):
            terms.add(label)
    return sorted(terms, key=len, reverse=True)


def brand_regex(terms: list[str]) -> re.Pattern | None:
    """Whole words only: "acme" matches "Acme Ltd" and "acme.com", never "acmetools" or "macme"."""
    terms = [t for t in terms if t]
    if not terms:
        return None
    return re.compile(r"(?<![\w])(?:" + "|".join(re.escape(t) for t in sorted(terms, key=len, reverse=True)) + r")(?![\w])", re.I)


def cited_domain(domains, host: str) -> bool:
    """Cited means the answer links to this site's own domain (or a subdomain). A source title that
    happens to contain the brand word is not a citation of the site (ENG-02)."""
    h = budget.bare_host(host)
    return bool(h) and any(d == h or d.endswith("." + h) for d in domains or [])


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


def plan_month(site: dict, total: int, *, per_prompt: float | None = None, now: datetime | None = None,
               engines_label: str = "every engine") -> dict:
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
            bits.append(f"{n} of {total} prompts run this month, {runs} time{'s' if runs > 1 else ''} each on {engines_label}, "
                        f"to stay inside the monthly limit (USD {b['cap']:g}, {reserve_txt}).")
        return {"prompts": n, "runs": runs, "note": " ".join(bits) or None, "budget": money}
    return {"prompts": 0, "runs": 0, "budget": money,
            "note": (f"Not enough of this month's DataForSEO limit left for AI answer checks (USD {left:.2f} left, {reserve_txt}, about USD "
                     f"{per_prompt:.2f} per prompt per run on {engines_label}, {RUNS_PER_MONTH} runs a month).")}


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
        t = dataforseo.post(f"ai_optimization/{se}/llm_responses/live", body, host=host, site_id=site_id, job_id=job_id, estimate=est,
                            units={"retry": True, "retry_reason": "country refused"})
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
    "ok", "failed" (the Claude call or its JSON failed), "capped" (the monthly Claude limit
    was reached, nothing paid) or "not_run" (no Claude key), so an empty list is never
    mistaken for "no brands named"."""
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
            from . import paid_cache
            msg = paid_cache.claude_create(client, "brand_extraction", model=config.EXTRACT_MODEL, max_tokens=8000,
                                           messages=[{"role": "user", "content": prompt}])
            text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
            got = set()
            for d in json.loads(re.search(r"\[.*\]", text, re.S).group(0)):
                if isinstance(d.get("i"), int) and d["i"] in idx:
                    out[d["i"]] = [str(b)[:80] for b in (d.get("brands") or [])][:MAX_BRANDS]
                    got.add(d["i"])
            for i in idx:
                status[i] = "ok" if i in got else "failed"
        except budget.CapReached as e:  # the monthly Claude limit: nothing was paid, a later job fills these
            log.warning("brand extraction batch at %s not run: %s", idx[0], e)
            for i in idx:
                status[i] = "capped"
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


def rotate_prompts(prompts: list[dict], n: int, ms: datetime) -> list[dict]:
    """The n prompts measured in the month starting at ms (ENG-12). Prompts are interleaved by campaign
    (one from each campaign in turn, code order inside a campaign), so any window is spread across
    campaigns; the window moves on by n every month, so no prompt is left out month after month."""
    if n >= len(prompts):
        return list(prompts)
    if n <= 0:
        return []
    groups: dict = {}
    for p in prompts:
        groups.setdefault(p.get("campaign") or "", []).append(p)
    order, lists = [], list(groups.values())
    for i in range(max(len(g) for g in lists)):
        order += [g[i] for g in lists if i < len(g)]
    off = ((ms.year * 12 + ms.month - 1) * n) % len(order)
    return (order[off:] + order[:off])[:n]


def engine_name(e: str) -> str:
    from .vps_runs import NAMES
    return NAMES.get(e, e)


def _names(es) -> str:
    n = [engine_name(e) for e in es]
    return n[0] if len(n) == 1 else ", ".join(n[:-1]) + " and " + n[-1]


def engine_routes(engines: list[str]) -> dict:
    """{engine: "vps" | "dataforseo"}: VPS for every engine the VPS collector runs (vps_runs), DataForSEO
    for the rest. Google AI Mode has no local collector and always uses DataForSEO."""
    from . import vps_runs
    on_vps = set(vps_runs.vps_engines()) if vps_runs.configured() else set()
    return {e: ("vps" if e in on_vps else "dataforseo") for e in engines}


def month_plan(site: dict, prompt_set_version: int, prompts: list[dict], engines: list[str], now: datetime | None = None) -> dict:
    """This month's stored plan for the prompt set (ve_llm_month_plans), made at run 1 and then kept,
    so runs 2 and 3 ask the same prompts. A plan with no prompts and no pass yet is worked out again
    (the limit may have been raised).

    engine_plan holds each engine's route and prompts: VPS engines take every prompt and every pass
    the month still fits; DataForSEO engines are sized to the money left, priced on DataForSEO
    engines only, and rotate which prompts they cover each month. prompt_ids is every prompt any
    engine asks, runs_planned the most passes any engine runs."""
    now = now or _now()
    ms = month_start(now)
    q = {"site_id": site["site_id"], "month_start": ms, "prompt_set_version": prompt_set_version}
    plan = col(MONTH_PLANS).find_one(q)
    if plan and (plan.get("prompt_ids") or plan.get("passes")):
        return plan
    routes = engine_routes(engines)
    vps_e = [e for e in engines if routes[e] == "vps"]
    dfs_e = [e for e in engines if routes[e] == "dataforseo"]
    target_runs = passes_possible(now)
    engine_plan, bits = {}, []
    from . import vps_runs
    if not vps_e and vps_runs.configured():
        src = vps_runs.capabilities().get("source") or ""
        if src.startswith("capabilities failed"):  # said, so a month on DataForSEO only is never a silent downgrade
            bits.append(f"The VPS AI answer route did not answer when this month's plan was made ({src}), so every engine uses DataForSEO this month.")
    if vps_e:
        for e in vps_e:
            engine_plan[e] = {"via": "vps", "prompt_ids": [p["_id"] for p in prompts], "prompts_measured": len(prompts), "runs_planned": target_runs}
        bits.append(f"{_names(vps_e)} run on the VPS browser at no DataForSEO cost: all {len(prompts)} prompts, "
                    f"{target_runs} run{'s' if target_runs != 1 else ''} each this month.")
        if target_runs < RUNS_PER_MONTH:
            bits.append(f"Only {target_runs} run{'s' if target_runs != 1 else ''} per prompt on the VPS engines this month instead of "
                        f"{RUNS_PER_MONTH}: the month ends before {RUNS_PER_MONTH} weekly passes fit.")
    pm = {"prompts": 0, "runs": 0, "note": None, "budget": None}
    if dfs_e:
        if vps_e and not dataforseo.configured():  # (with no VPS engine, run() already stops when DataForSEO is not set up)
            pm["note"] = f"{_names(dfs_e)} were not asked: DataForSEO is not set up on the engine."
        else:
            # Priced at the estimates times how far real charges ran above them over the last 5 weeks.
            ratio = ai_cost_ratio(site.get("host") or "", now, since=now - timedelta(days=35))
            label = "every engine" if not vps_e else f"{_names(dfs_e)} (DataForSEO)"
            pm = plan_month(site, len(prompts), per_prompt=sum(ALL_ENGINES[e][2] for e in dfs_e) * ratio, now=now, engines_label=label)
        chosen = rotate_prompts(prompts, pm["prompts"], ms)
        for e in dfs_e:
            engine_plan[e] = {"via": "dataforseo", "prompt_ids": [p["_id"] for p in chosen], "prompts_measured": len(chosen), "runs_planned": pm["runs"]}
        if pm["note"]:
            bits.append(pm["note"])
        if 0 < len(chosen) < len(prompts):
            who = f"{_names(dfs_e)}: " if vps_e else ""
            bits.append(f"{who}{len(chosen)} of {len(prompts)} prompts measured this month: a different set, spread across "
                        f"the campaigns, rotates in each month so every prompt is measured over time.")
    measured = [p for p in prompts if any(p["_id"] in set(ep["prompt_ids"]) for ep in engine_plan.values() if ep["runs_planned"])]
    runs_planned = max((ep["runs_planned"] for ep in engine_plan.values() if ep["prompts_measured"]), default=0)
    note = " ".join(bits) or None
    doc = {"month": month_label(ms), "prompt_ids": [p["_id"] for p in measured], "prompt_codes": [p.get("code") for p in measured],
           "prompts_total": len(prompts), "prompts_measured": len(measured), "rotation": "campaign_interleaved_monthly",
           "runs_planned": runs_planned, "engines": engines, "routes": routes, "engine_plan": engine_plan,
           "plan_note": note, "note": note, "budget": pm["budget"], "passes": [], "created_at": now}
    col(MONTH_PLANS).update_one(q, {"$set": doc}, upsert=True)
    return col(MONTH_PLANS).find_one(q)


def plan_engines(plan: dict, engines: list[str]) -> dict:
    """{engine: {via, prompt_ids, runs_planned}} for the engines this month's plan covers. Plans made
    before engine_plan existed ran every engine on DataForSEO over the plan's prompt list."""
    ep = plan.get("engine_plan")
    if ep:
        return {e: ep[e] for e in engines if e in ep}
    return {e: {"via": "dataforseo", "prompt_ids": list(plan.get("prompt_ids") or []), "runs_planned": int(plan.get("runs_planned") or 0)}
            for e in engines if e in (plan.get("engines") or engines)}


def coverage(site_id: str, ms: datetime, plan: dict, eplan: dict) -> dict:
    """{engine: {via, planned, measured, failed, label}} for the month: measured = planned prompts with at
    least one stored answer (failed runs are not answers), failed = runs stored as failed, by reason."""
    out = {}
    texts_by_id = {}
    pids = {i for ep in eplan.values() for i in ep["prompt_ids"]}
    for p in col("ve_prompts").find({"_id": {"$in": list(pids)}}, {"prompt": 1}):
        texts_by_id[p["_id"]] = p["prompt"].lower()
    rows = list(col("ve_platform_runs").find({"site_id": site_id, "engine": {"$in": list(eplan)}, **month_query(ms)},
                                             {"prompt": 1, "engine": 1, "status": 1, "error_code": 1}))
    for e, ep in eplan.items():
        planned = {texts_by_id[i] for i in ep["prompt_ids"] if i in texts_by_id}
        got = {(r.get("prompt") or "").lower() for r in rows if r["engine"] == e and r.get("status") != "failed"} & planned
        failed: dict = {}
        for r in rows:
            if r["engine"] == e and r.get("status") == "failed":
                failed[r.get("error_code") or "failed"] = failed.get(r.get("error_code") or "failed", 0) + 1
        via = "VPS browser" if ep["via"] == "vps" else "DataForSEO"
        label = f"{len(got)} of {len(planned)} prompts measured on {engine_name(e)} ({via})" if planned else \
            f"{engine_name(e)}: no prompts planned this month ({via})"
        if failed:
            label += "; failed runs: " + ", ".join(f"{n} {c.replace('_', ' ')}" for c, n in sorted(failed.items()))
        out[e] = {"via": ep["via"], "planned": len(planned), "measured": len(got), "failed": failed, "label": label}
    return out


def run(site: dict, prompt_set_version: int, job_id, progress=None, refresh_job_id=None) -> dict:
    """One weekly pass (see the module doc). With refresh_job_id (REF-01, a re-pull refresh) it runs instead ONE extra
    pass outside RUNS_PER_MONTH over the month plan's prompts and engines: run_number is the next number after every
    run stored this month (never below RUNS_PER_MONTH + 1, so it never takes a weekly pass's number), and every run
    doc carries refresh_pass True and refresh_job_id. Refresh runs never count as weekly passes here (G2: measure
    counts passes_done without them). A retried refresh job fills only the rows its own pass is still missing."""
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    prompts = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": prompt_set_version}).sort("code", 1))
    if not prompts:
        return {"status": "skipped", "note": "No prompt set yet."}
    from . import vps_runs
    if not dataforseo.configured() and not (vps_runs.configured() and vps_runs.vps_engines()):
        return {"status": "skipped", "note": "DataForSEO is not set up on the engine and no AI engine runs on the VPS."}
    now = _now()
    ws, ms = week_start(now), month_start(now)
    tloc = target_location(site)
    serp_loc, serp_lang = tloc["location_name"], tloc["language_code"]
    engines = list(ENGINES) + (list(SERP_ENGINES) if serp_loc else [])
    plan = month_plan(site, prompt_set_version, prompts, engines, now)
    # Runs 2 and 3 ask only the engines run 1 was sized for (a search location found mid month
    # would otherwise add Google AI engines the month's money was not planned for).
    engines = [e for e in engines if e in (plan.get("engines") or engines)]
    eplan = plan_engines(plan, engines)
    engines = [e for e in engines if e in eplan]
    note = plan.get("plan_note") if "plan_note" in plan else plan.get("note")
    if not serp_loc:
        note = " ".join(x for x in [note, "Google AI Overviews and AI Mode were skipped: no search location is known for this site yet."] if x)
    by_id = {p["_id"]: p for p in prompts}
    planned = [by_id[i] for i in plan.get("prompt_ids") or [] if i in by_id]
    eprompts = {e: {i for i in ep["prompt_ids"] if i in by_id} for e, ep in eplan.items()}
    eruns = {e: int(ep.get("runs_planned") or 0) for e, ep in eplan.items()}
    n, runs_planned = len(planned), int(plan.get("runs_planned") or 0)
    texts = {p["prompt"].lower() for p in planned}
    # This month's stored runs, matched by prompt text, so a prompt kept through a hand edit is not
    # asked twice in one month. Runs stored before run numbers existed count as run 1. A run stored
    # as failed is not done (a retry in the same pass asks it again), but it does count as a pass started.
    done: dict = {}
    started: dict = {}
    last_seen = None
    max_run, refresh_k, refresh_done = 0, None, {}
    for r in col("ve_platform_runs").find({"site_id": site_id, "engine": {"$in": list(ALL_ENGINES)}, **month_query(ms)},
                                          {"prompt": 1, "engine": 1, "run_number": 1, "captured_at": 1, "status": 1,
                                           "refresh_pass": 1, "refresh_job_id": 1}):
        t = (r.get("prompt") or "").lower()
        max_run = max(max_run, int(r.get("run_number") or 1))
        if r.get("refresh_pass"):  # a refresh pass is not a weekly pass: it never moves the weekly schedule
            if refresh_job_id is not None and str(r.get("refresh_job_id")) == str(refresh_job_id):
                refresh_k = int(r.get("run_number") or 0) or refresh_k
                if r.get("status") != "failed":
                    refresh_done.setdefault((t, r["engine"]), set()).add(r.get("run_number"))
            continue
        started.setdefault((t, r["engine"]), set()).add(r.get("run_number") or 1)
        if r.get("status") != "failed":
            done.setdefault((t, r["engine"]), set()).add(r.get("run_number") or 1)
        if t in texts and r.get("captured_at"):
            c = r["captured_at"] if r["captured_at"].tzinfo else r["captured_at"].replace(tzinfo=timezone.utc)
            last_seen = max(last_seen or c, c)
    passes_done = max((k for (t, e), ks in started.items() if t in texts and e in engines for k in ks), default=0)
    # One new pass a week: run 1 in the month's first geo job, run 2 at least PASS_GAP later, then run 3.
    # Inside the gap, a retried or re-run job only fills the current pass.
    passes = plan.get("passes") or []
    last_start = passes[-1]["started_at"] if passes else last_seen
    if last_start is not None and last_start.tzinfo is None:
        last_start = last_start.replace(tzinfo=timezone.utc)
    same_week = last_start is not None and now - last_start < PASS_GAP
    k = (passes[-1]["run_number"] if passes else passes_done) if same_week else passes_done + 1
    period = {"month_start": ms, "period": month_label(ms), "passes_done": passes_done, "runs_planned": runs_planned}
    routes = {e: ep["via"] for e, ep in eplan.items()}
    period["routes"] = routes
    if not n or not runs_planned:
        return {"status": "ok", "runs": 0, "prompts": 0, "runs_per_prompt": runs_planned, "cached": False, **period,
                "note": note or "No prompts fit this month's AI run budget."}
    if refresh_job_id is not None:
        k = refresh_k or max(RUNS_PER_MONTH, max_run) + 1
        period.update(refresh_pass=True, refresh_job_id=str(refresh_job_id), refresh_run_number=k)
        todo = [(p, e, k) for p in planned for e in engines
                if p["_id"] in eprompts[e] and eruns[e] and k not in refresh_done.get((p["prompt"].lower(), e), set())]
        if not todo:
            return {"status": "ok", "runs": 0, "prompts": n, "prompts_total": len(prompts), "runs_per_prompt": runs_planned, "cached": True,
                    "run_number": k, **period, "note": f"The refresh pass (run {k}) is already done for this refresh; no AI engine was asked again."}
    else:
        todo = [(p, e, k) for p in planned for e in engines
                if p["_id"] in eprompts[e] and k <= eruns[e] and k not in done.get((p["prompt"].lower(), e), set())] if k >= 1 else []
    if refresh_job_id is None and (k > runs_planned or (not todo and k == runs_planned)):
        log.info("site %s: month's %s runs done, using cached data", site_id, runs_planned)
        return {"status": "ok", "runs": 0, "prompts": n, "prompts_total": len(prompts), "runs_per_prompt": runs_planned, "cached": True, **period,
                "note": f"This month's {runs_planned} run{'s' if runs_planned != 1 else ''} per prompt are done, so no AI engine was asked again; "
                        f"the reports use this month's runs cached in the database until {next_month_start(now).date().isoformat()}."}
    if not todo:
        nxt = (last_start + PASS_GAP).date().isoformat() if last_start else None
        return {"status": "ok", "runs": 0, "prompts": n, "prompts_total": len(prompts), "runs_per_prompt": runs_planned, "cached": True, **period,
                "note": f"Run {k} of {runs_planned} for this month is already done, so no AI engine was asked again; run {k + 1} starts "
                        f"with the weekly geo job" + (f" from {nxt}." if nxt else ".")}
    vps_todo = [t for t in todo if routes.get(t[1]) == "vps"]
    dfs_todo = [t for t in todo if routes.get(t[1]) != "vps"]
    # Only DataForSEO calls cost money from the monthly limit; VPS runs are never trimmed by it.
    dfs_todo, fit_note = fit_pass(site, dfs_todo, k, now)
    if fit_note:
        note = " ".join(x for x in [note, fit_note] if x)
    if not dfs_todo and not vps_todo:
        return {"status": "ok", "runs": 0, "prompts": n, "prompts_total": len(prompts), "runs_per_prompt": runs_planned, "cached": False, **period, "note": note}
    if refresh_job_id is not None:
        if not refresh_k:
            col(MONTH_PLANS).update_one({"_id": plan["_id"]}, {"$push": {"refresh_passes": {
                "run_number": k, "started_at": now, "refresh_job_id": str(refresh_job_id)}}})
    elif not same_week:
        col(MONTH_PLANS).update_one({"_id": plan["_id"]}, {"$push": {"passes": {"run_number": k, "started_at": now}}})
    brand_re = brand_regex(match_terms(site))
    comp_res = competitor_patterns(site)
    errors, full_answers, saved, failed = [], {}, [], []
    ctx = {"site_id": site_id, "host": host, "prompt_set_version": prompt_set_version, "runs_planned": runs_planned,
           "week_start": ws, "month_start": ms, "tloc": tloc, "refresh_job_id": refresh_job_id}

    def one(pe):
        p, e, k = pe
        for attempt in (1, 2):
            try:
                if e in SERP_ENGINES:
                    r = ask_serp(e, p["prompt"], host=host, site_id=site_id, job_id=job_id, location_name=serp_loc, language_code=serp_lang)
                else:
                    r = ask(e, p["prompt"], host=host, site_id=site_id, job_id=job_id, location=tloc)
            except budget.CapReached as ex:
                errors.append(str(ex))
                break
            except dataforseo.DfsError as ex:
                if attempt == 2 or "40101" not in str(ex):  # 40101 = DataForSEO's search engine hiccup, worth one retry
                    errors.append(f"{e}: {ex}")
                    break
                continue
            # Paid for: stored at once (ENG-06), so a crash later in the pass never pays for this answer again.
            doc = save_run(ctx, p, k, {**r, "via": "dataforseo"}, brand_re, comp_res)
            full_answers[doc["_id"]] = r["answer"]
            saved.append(doc)
            return
        return

    if dfs_todo:
        # run_in_scope: pool threads keep the job's cost scope and Claude site context (REF-06), so the answers and
        # any Claude call made while saving them are ledgered against this pull and counted in the site's caps.
        with ThreadPoolExecutor(max_workers=4) as pool:
            for i, _ in enumerate(pool.map(cost_events.run_in_scope(one), dfs_todo)):
                if progress and i % 8 == 0:
                    progress("ai_answers", f"{i + 1} of {len(dfs_todo)} AI answers")

    vps_stats = {}
    if vps_todo:
        def on_result(it, r):
            doc = save_run(ctx, it[0], it[2], r, brand_re, comp_res)
            full_answers[doc["_id"]] = r["answer"]
            saved.append(doc)

        def on_failure(it, code, reason):
            failed.append(save_failed(ctx, it[0], it[2], it[1], code, reason))

        vps_stats = vps_runs.run_queue(vps_todo, tloc, on_result, on_failure, progress=progress)

    # Brands are read afterwards, for this pass and for any answer a crashed or capped job left pending.
    fill = fill_brands(site_id, ms, brand_re, full_answers)
    docs = list(col("ve_platform_runs").find({"_id": {"$in": [d["_id"] for d in saved]}}, {"cited": 1, "mentioned": 1}))
    if refresh_job_id is None:
        period["passes_done"] = max(passes_done, k if (docs or failed) else 0)
    cov = coverage(site_id, ms, plan, eplan)
    # Said whenever it is not the plain case (every planned prompt measured on DataForSEO, nothing failed).
    partial = any(c["measured"] < c["planned"] or c["failed"] or c["via"] == "vps" for c in cov.values())
    cov_note = ("Coverage this month: " + "; ".join(c["label"] for c in cov.values()) + ".") if cov and partial else None
    base = plan["plan_note"] if "plan_note" in plan else plan.get("note")
    col(MONTH_PLANS).update_one({"_id": plan["_id"]}, {"$set": {"coverage": cov, "coverage_note": cov_note, "coverage_at": _now(),
                                                               "plan_note": base, "note": " ".join(x for x in [base, cov_note] if x) or None}})
    note = " ".join(x for x in [note, cov_note] if x) or None
    for e, st in vps_stats.items():
        for c, cnt in st["codes"].items():
            errors.append(f"{e} (VPS): {cnt} {c.replace('_', ' ')}")
    return {"status": "ok" if docs else "error", "runs": len(docs), "failed_runs": len(failed), "prompts": n, "prompts_total": len(prompts),
            "runs_per_prompt": runs_planned, "note": note, "run_number": k, "cached": False, **period, "brands": fill,
            "coverage": cov, "vps": vps_stats, "errors": sorted(set(errors))[:8], "cited": sum(bool(d.get("cited")) for d in docs),
            "mentioned": sum(bool(d.get("mentioned")) for d in docs)}


def run_key(site_id: str, prompt_set_version, month_start_: datetime, prompt_id, engine: str, run_number: int) -> dict:
    """The unique identity of one stored AI run (ENG-06, unique index in db.ensure_indexes)."""
    return {"site_id": site_id, "prompt_set_version": prompt_set_version, "month_start": month_start_, "prompt_id": prompt_id,
            "engine": engine, "run_number": run_number}


def _refresh_fields(ctx: dict) -> dict:
    """refresh_pass and refresh_job_id on every run of a refresh pass (REF-01; G2's measure leaves them out of passes_done)."""
    rj = ctx.get("refresh_job_id")
    return {"refresh_pass": True, "refresh_job_id": str(rj)} if rj is not None else {}


def save_run(ctx: dict, p: dict, k: int, r: dict, brand_re, comp_res) -> dict:
    """Upsert one AI run as soon as its answer is back. Brands are filled in afterwards (brands_status
    "pending" until fill_brands reads them; "no_answer" when there is no text to read)."""
    host, tloc = ctx["host"], ctx["tloc"]
    domains = sorted({_host(u) for u in r["cited_urls"] if _host(u)})
    mentioned = bool(brand_re and brand_re.search(r["answer"]))
    key = run_key(ctx["site_id"], ctx["prompt_set_version"], ctx["month_start"], p["_id"], r["engine"], k)
    doc = {
        **key, "prompt_code": p.get("code"), "prompt": p["prompt"], "campaign": p.get("campaign"), "mode": r["mode"], "model": r["model"],
        "runs_planned": ctx["runs_planned"], "session_mode": r.get("session_mode"),
        "location": r.get("location"), "location_code": r.get("location_code"), "location_param": r.get("location_param"),
        "location_note": r.get("location_note"), "location_source": tloc["source"] if r.get("location") else None,
        "language_code": r.get("language_code"),
        "web_search": r.get("web_search"), "web_search_evidence": r.get("web_search_evidence"),
        "web_search_requested": r.get("web_search_requested"), "search_results_count": r.get("search_results_count"),
        "captured_at": _now(), "week_start": ctx["week_start"], "cited_urls": r["cited_urls"], "cited_domains": domains,
        "cited": cited_domain(domains, host), "cited_names": r.get("cited_names") or [], "has_answer": r["has_answer"],
        "mentioned": mentioned, "our_position": None, "brands_named": [], "brands_status": "pending" if r["answer"] else "no_answer",
        "competitors_mentioned": [name for name, rx in comp_res if rx.search(r["answer"])],
        "answer": r["answer"][:STORE_ANSWER_CHARS], "answer_chars": len(r["answer"]), "answer_truncated": len(r["answer"]) > STORE_ANSWER_CHARS,
        "fan_out_queries": r["fan_out_queries"], "cost_usd": r["cost_usd"],
        "source": r.get("source") or ("dataforseo_serp" if r["engine"] in SERP_ENGINES else "dataforseo_llm_responses"),
        "via": r.get("via") or "dataforseo", "status": "ok", "error": None, "error_code": None,
        "proxy": r.get("proxy"), "parse_confidence": r.get("parse_confidence"),
        **_refresh_fields(ctx),
    }
    got = col("ve_platform_runs").find_one_and_update(key, {"$set": doc}, upsert=True, return_document=True, projection={"_id": 1})
    doc["_id"] = got["_id"]
    return doc


def save_failed(ctx: dict, p: dict, k: int, engine: str, code: str, reason: str, via: str = "vps") -> dict:
    """Store a run that produced no real answer (blocked, captcha, timeout, lock busy, bad output) with
    its reason. has_answer False keeps it out of every rate, cited and mentioned stay None (unknown,
    never "not cited"), and status "failed" lets a retry of the same pass ask it again. A stored answer
    for the same run is never replaced by a failure."""
    key = run_key(ctx["site_id"], ctx["prompt_set_version"], ctx["month_start"], p["_id"], engine, k)
    have = col("ve_platform_runs").find_one({**key, "status": {"$ne": "failed"}}, {"_id": 1})
    if have:
        return {"_id": have["_id"], **key, "status": "ok"}
    doc = {
        **key, "prompt_code": p.get("code"), "prompt": p["prompt"], "campaign": p.get("campaign"), "mode": None, "model": None,
        "runs_planned": ctx["runs_planned"], "session_mode": None, "location": None, "location_code": None, "location_param": None,
        "location_note": None, "location_source": None, "language_code": None, "web_search": None, "web_search_evidence": None,
        "web_search_requested": None, "search_results_count": None, "captured_at": _now(), "week_start": ctx["week_start"],
        "cited_urls": [], "cited_domains": [], "cited": None, "cited_names": [], "has_answer": False, "mentioned": None,
        "our_position": None, "brands_named": [], "brands_status": "no_answer", "competitors_mentioned": [],
        "answer": "", "answer_chars": 0, "answer_truncated": False, "fan_out_queries": [], "cost_usd": None,
        "source": "vps_anthropic_api" if (via == "vps" and engine == "claude") else ("vps_browser" if via == "vps" else "dataforseo"),
        "via": via, "status": "failed", "error": str(reason)[:500], "error_code": code,
        **_refresh_fields(ctx),
    }
    got = col("ve_platform_runs").find_one_and_update(key, {"$set": doc}, upsert=True, return_document=True, projection={"_id": 1})
    doc["_id"] = got["_id"]
    return doc


FILL_STATUSES = ["pending", "capped"]  # "failed" is not retried: that answer was already paid for once


def fill_brands(site_id: str, ms: datetime, brand_re, full_answers: dict | None = None) -> dict:
    """Read the brands named in this month's stored answers still waiting for it, and the site's
    position among them. Uses the full answer when this job still holds it, else the stored text."""
    full_answers = full_answers or {}
    rows = list(col("ve_platform_runs").find({"site_id": site_id, "month_start": ms, "brands_status": {"$in": FILL_STATUSES}},
                                             {"answer": 1, "mentioned": 1}))
    if not rows:
        return {"read": 0, "status": {}}
    texts = [full_answers.get(r["_id"]) or r.get("answer") or "" for r in rows]
    got, st = extract_brands_status(texts)
    counts: dict = {}
    for r, named, bst in zip(rows, got, st):
        pos = next((i + 1 for i, b in enumerate(named) if brand_re and brand_re.search(b)), None) if r.get("mentioned") else None
        col("ve_platform_runs").update_one({"_id": r["_id"]}, {"$set": {"brands_named": named, "brands_status": bst, "our_position": pos}})
        counts[bst] = counts.get(bst, 0) + 1
    return {"read": len(rows), "status": counts}


def rescore_runs(site: dict, months: list[datetime] | None = None) -> dict:
    """Score stored runs again with the whole word brand match and domain only citations (ENG-02).
    Runs on the database the engine is set to: try it on drfizz_paritytest first, then backfill.
    A truncated stored answer only ever gains a mention (the cut text may have held one)."""
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    brand_re = brand_regex(match_terms(site))
    q = {"site_id": site_id, "status": {"$ne": "failed"}}  # a failed run has no answer to score
    if months:
        q["month_start"] = {"$in": [month_start(m) for m in months]}
    changed = seen = 0
    for r in col("ve_platform_runs").find(q, {"answer": 1, "answer_truncated": 1, "cited_domains": 1, "cited_urls": 1, "mentioned": 1,
                                             "cited": 1, "brands_named": 1, "our_position": 1}):
        seen += 1
        domains = r.get("cited_domains") or sorted({_host(u) for u in r.get("cited_urls") or [] if _host(u)})
        mentioned = bool(brand_re and brand_re.search(r.get("answer") or ""))
        if r.get("answer_truncated") and r.get("mentioned"):
            mentioned = mentioned or bool(r.get("mentioned"))
        cited = cited_domain(domains, host)
        pos = next((i + 1 for i, b in enumerate(r.get("brands_named") or []) if brand_re and brand_re.search(b)), None) if mentioned else None
        upd = {"mentioned": mentioned, "cited": cited, "our_position": pos}
        if any(r.get(k) != v for k, v in upd.items()):
            col("ve_platform_runs").update_one({"_id": r["_id"]}, {"$set": {**upd, "rescored_at": _now(), "rescore": "ENG-02"}})
            changed += 1
    return {"runs": seen, "changed": changed}
