"""C3: ask ChatGPT, Claude, Gemini and Perplexity the site's prompt set (with
web search on, like a real user) through DataForSEO LLM Responses, plus Google
AI Overviews and AI Mode through DataForSEO SERP, and store
each real answer: the sources it cited, the brands it named, and whether this
site was cited or mentioned.

Cost: every call checks the site's monthly DataForSEO limit first and the real
charge is written to the ledger. How many prompts run this week is set by the
money left this month, so the weekly runs fit inside the limit."""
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
PER_PROMPT = sum(e[2] for e in ALL_ENGINES.values())
MIN_PROMPTS = 5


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


def prompts_this_week(site: dict, total: int) -> tuple[int, str | None]:
    """How many prompts fit in this week's share of the money left this month."""
    b = budget.get_budget(site.get("host") or "")
    left = max(0.0, float(b["left"]))
    now = datetime.now(timezone.utc)
    nxt = (now.replace(day=28) + timedelta(days=4)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    weeks_left = max(1.0, (nxt - now).days / 7)
    n = int((left / weeks_left) // PER_PROMPT)
    if n >= total:
        return total, None
    if n < MIN_PROMPTS:
        return 0, f"Not enough of this month's DataForSEO limit left for AI answer checks (USD {left:.2f} left, about USD {PER_PROMPT:.2f} per prompt on {len(ALL_ENGINES)} engines)."
    return n, f"{n} of {total} prompts ran this week to stay inside the monthly limit (USD {b['cap']:g})."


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
            "location": location_name}


def ask(engine: str, prompt: str, *, host: str, site_id: str, job_id) -> dict:
    se, model, est = ENGINES[engine]
    t = dataforseo.post(f"ai_optimization/{se}/llm_responses/live", {"user_prompt": prompt, "model_name": model, "web_search": True},
                        host=host, site_id=site_id, job_id=job_id, estimate=est)
    res = (t.get("result") or [{}])[0] or {}
    text, urls = [], []
    for it in res.get("items") or []:
        for s in it.get("sections") or []:
            if s.get("text"):
                text.append(s["text"])
            for a in s.get("annotations") or []:
                if a.get("url") and a["url"] not in urls:
                    urls.append(a["url"])
    answer = "\n".join(text).strip()
    return {"engine": engine, "mode": "web_search", "model": res.get("model_name") or model, "answer": answer,
            "cited_urls": urls[:50], "cited_names": [], "has_answer": bool(answer), "cost_usd": t.get("cost"), "fan_out_queries": (res.get("fan_out_queries") or [])[:10]}


def extract_brands(answers: list[str]) -> list[list[str]]:
    """Business and brand names each answer recommends, in order (Claude, in batches of 15)."""
    out = [[] for _ in answers]
    if not config.ANTHROPIC_API_KEY or not answers:
        return out
    import anthropic
    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    for start in range(0, len(answers), 15):
        payload = [{"i": i, "answer": answers[i][:2000]} for i in range(start, min(len(answers), start + 15))]
        prompt = ("For each AI answer below, list the business, product, agency, platform or person names it recommends or names as options, "
                  "in the order they appear. Exclude publishers that are only cited as sources, and generic words. "
                  'Answer with JSON only: [{"i":0,"brands":["..."]}]\n\n' + json.dumps(payload, ensure_ascii=False))
        try:
            msg = client.messages.create(model=config.EXTRACT_MODEL, max_tokens=6000, messages=[{"role": "user", "content": prompt}])
            text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
            for d in json.loads(re.search(r"\[.*\]", text, re.S).group(0)):
                if isinstance(d.get("i"), int) and 0 <= d["i"] < len(out):
                    out[d["i"]] = [str(b)[:80] for b in (d.get("brands") or [])][:25]
        except Exception as e:  # noqa: BLE001 - that batch keeps empty brands; cited/mentioned do not depend on them
            log.warning("brand extraction batch %s failed: %s", start, type(e).__name__)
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
    done = {((r.get("prompt") or "").lower(), r["engine"]) for r in col("ve_platform_runs").find(
        {"site_id": site_id, "week_start": ws}, {"prompt": 1, "engine": 1})}
    n, note = prompts_this_week(site, len(prompts))
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "location_name": {"$ne": None}}, sort=[("created_at", -1)])
    serp_loc = (dfs or {}).get("location_name")
    serp_lang = (dfs or {}).get("language_code") or "en"
    engines = list(ENGINES) + (list(SERP_ENGINES) if serp_loc else [])
    if not serp_loc:
        note = " ".join(x for x in [note, "Google AI Overviews and AI Mode were skipped: no search location is known for this site yet."] if x)
    todo = [(p, e) for p in prompts[:n] for e in engines if (p["prompt"].lower(), e) not in done]
    if not todo:
        return {"status": "ok", "runs": 0, "note": note or "This week's runs are already done."}
    terms = brand_terms(site)
    brand_re = re.compile("|".join(re.escape(t) for t in terms), re.I) if terms else None
    loc = (site.get("meta") or {}).get("country") or None

    results, errors = [], []

    def one(pe):
        p, e = pe
        for attempt in (1, 2):
            try:
                if e in SERP_ENGINES:
                    return p, ask_serp(e, p["prompt"], host=host, site_id=site_id, job_id=job_id, location_name=serp_loc, language_code=serp_lang)
                return p, ask(e, p["prompt"], host=host, site_id=site_id, job_id=job_id)
            except budget.CapReached as ex:
                errors.append(str(ex))
                break
            except dataforseo.DfsError as ex:
                if attempt == 2 or "40101" not in str(ex):  # 40101 = DataForSEO's search engine hiccup, worth one retry
                    errors.append(f"{e}: {ex}")
                    break
        return p, None

    with ThreadPoolExecutor(max_workers=4) as pool:
        for i, (p, r) in enumerate(pool.map(one, todo)):
            if r:
                results.append((p, r))
            if progress and i % 8 == 0:
                progress("ai_answers", f"{i + 1} of {len(todo)} AI answers")

    answered = [i for i, (_, r) in enumerate(results) if r["answer"]]
    got = extract_brands([results[i][1]["answer"] for i in answered])
    brands = [[] for _ in results]
    for i, b in zip(answered, got):
        brands[i] = b
    now = datetime.now(timezone.utc)
    docs = []
    for (p, r), named in zip(results, brands):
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
            "location": r.get("location") or loc, "captured_at": now, "week_start": ws, "cited_urls": r["cited_urls"], "cited_domains": domains,
            "cited": cited, "cited_names": r.get("cited_names") or [], "has_answer": r["has_answer"], "mentioned": mentioned, "our_position": pos,
            "brands_named": named, "answer": r["answer"][:20000], "fan_out_queries": r["fan_out_queries"], "cost_usd": r["cost_usd"],
            "source": "dataforseo_serp" if r["engine"] in SERP_ENGINES else "dataforseo_llm_responses",
        })
    if docs:
        col("ve_platform_runs").insert_many(docs)
    return {"status": "ok" if docs else "error", "runs": len(docs), "prompts": n, "note": note,
            "errors": sorted(set(errors))[:5], "cited": sum(d["cited"] for d in docs), "mentioned": sum(d["mentioned"] for d in docs)}
