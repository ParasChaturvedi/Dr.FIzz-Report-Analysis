"""Microsoft Clarity behaviour on money and target pages.

Reads ctx["clarity"] (build_ctx: the daily per URL rows the app pulled from the free
Clarity Data Export API into ve_clarity_daily, device "all", last 28 days). Per URL
(query string and fragment dropped) sessions are summed and each rate is weighted by
sessions. Only pages with at least min_sessions and that are money pages (page kind
in money_kinds) or optimise targets are checked.

clarity.rage_clicks   share of sessions with rage clicks at or above rage_pct
clarity.dead_clicks   share of sessions with dead clicks at or above dead_pct
clarity.low_scroll    average scroll depth below scroll_low (pages of scroll_min_words or more)
clarity.quick_backs   share of sessions with a quick back at or above quick_back_pct
clarity.js_errors     share of sessions with a script error at or above js_error_pct

A rate Clarity did not send stays None and its rule is not checked for that page.
Evidence carries the real numbers and a link to the Clarity project dashboard (the
heatmap page of one URL has no documented link format, so the page URL is given to
filter by). For human review only: apply_field is always None."""
from __future__ import annotations

from urllib.parse import quote, urlsplit, urlunsplit

from . import Skip, finding_from_spec, norm_url, section
from . import _shared as sh

NAME = "clarity"
RULES = ("rage_clicks", "dead_clicks", "low_scroll", "quick_backs", "js_errors")


def dashboard_url(project_id: str) -> str:
    return f"https://clarity.microsoft.com/projects/view/{quote(str(project_id), safe='')}/dashboard"


def _page_url(u: str) -> str:
    try:
        s = urlsplit(u)
        return urlunsplit((s.scheme, s.netloc, s.path, "", ""))
    except ValueError:
        return u


def _wavg(rows: list[dict], get) -> float | None:
    w = s = 0.0
    for r in rows:
        v, n = get(r), r.get("sessions") or 0
        if v is not None and n > 0:
            w += n
            s += float(v) * n
    return round(s / w, 2) if w else None


def _pct(field):
    return lambda r: (r.get(field) or {}).get("sessions_pct")


def aggregate(rows: list[dict]) -> dict:
    """{normalised url: summary} over daily rows."""
    by: dict = {}
    for r in rows or []:
        if not r.get("url"):
            continue
        u = _page_url(r["url"])
        by.setdefault(norm_url(u), {"url": u, "rows": []})["rows"].append(r)
    out = {}
    for k, g in by.items():
        rs = g["rows"]
        out[k] = {"url": g["url"], "days": len({r.get("date") for r in rs}), "sessions": int(sum(r.get("sessions") or 0 for r in rs)),
                  "scroll_depth": _wavg(rs, lambda r: r.get("scroll_depth")),
                  "rage_clicks_pct": _wavg(rs, _pct("rage_clicks")), "dead_clicks_pct": _wavg(rs, _pct("dead_clicks")),
                  "quick_backs_pct": _wavg(rs, _pct("quick_backs")), "js_errors_pct": _wavg(rs, _pct("js_errors")),
                  "excessive_scroll_pct": _wavg(rs, _pct("excessive_scroll")),
                  "engagement_active_s": _wavg(rs, lambda r: (r.get("engagement_time") or {}).get("active_s"))}
    return out


def evaluate(ctx):
    sec = section(ctx, NAME)
    if not sec:
        raise Skip("no clarity section in the ruleset")
    cl = ctx.get("clarity")
    if not cl:
        raise Skip("")  # Clarity is optional: not connected, nothing to say
    if not cl.get("rows"):
        raise Skip("Microsoft Clarity is connected but no daily data is stored for the last 28 days yet.")
    t = sec.get("thresholds") or {}
    money_kinds = set(sec.get("money_kinds") or [])
    intent_conf = section(ctx, "intent")
    inv = sh.inventory_by_url(ctx)
    targets = sh.optimise_targets_by_url(ctx)
    pages = ctx.get("pages_by_url") or {}
    link = dashboard_url(cl["project_id"])
    days = cl.get("days") or 28
    min_sessions = int(t.get("min_sessions", 100))
    out, checked = [], set()
    summary = aggregate(cl["rows"])
    for key, s in sorted(summary.items(), key=lambda kv: -kv[1]["sessions"]):
        if s["sessions"] < min_sessions:
            continue
        page = pages.get(key)
        tg = targets.get(key) or []
        kind = sh.page_kind(ctx, page, intent_conf, inv)[0] if page else None
        if not tg and kind not in money_kinds:
            continue
        url = (page or {}).get("final_url") or s["url"]
        base = {"clarity_project_id": cl["project_id"], "clarity_dashboard": link, "page_url": s["url"], "window_days": days,
                "days_with_data": s["days"], "sessions": s["sessions"], "page_kind": kind,
                "target_keyword": (tg[0].get("text") if tg else None)}
        common = {"sessions": s["sessions"], "days": days, "link": link, "page_url": s["url"]}

        def rate_rule(rule, field, low_key, high_key, sev=None):
            v = s[field]
            if v is None:
                return
            checked.add(f"{NAME}.{rule}")
            if v >= float(t[low_key]):
                high = v >= float(t[high_key])
                out.append(finding_from_spec(ctx, NAME, f"{NAME}.{rule}", url, severity=sev if sev is not None else (1 if high else None),
                                             metrics={**base, field: v, "threshold": t[low_key], "high_threshold": t[high_key]},
                                             pct=f"{v:g}", **common))

        rate_rule("rage_clicks", "rage_clicks_pct", "rage_pct", "rage_high_pct")
        rate_rule("dead_clicks", "dead_clicks_pct", "dead_pct", "dead_high_pct")
        rate_rule("quick_backs", "quick_backs_pct", "quick_back_pct", "quick_back_high_pct")
        rate_rule("js_errors", "js_errors_pct", "js_error_pct", "js_error_high_pct", sev=1)
        sd = s["scroll_depth"]
        words = (page or {}).get("word_count")
        if sd is not None and words is not None and words >= int(t.get("scroll_min_words", 400)):
            checked.add(f"{NAME}.low_scroll")
            if sd < float(t["scroll_low"]):
                out.append(finding_from_spec(ctx, NAME, f"{NAME}.low_scroll", url, severity=2 if sd < float(t["scroll_very_low"]) else None,
                                             metrics={**base, "scroll_depth": sd, "word_count": words, "threshold": t["scroll_low"],
                                                      "engagement_active_s": s["engagement_active_s"]},
                                             scroll=f"{sd:g}", **common))
    notes = []
    if not checked:
        notes.append(f"no money or target page had {min_sessions} or more Clarity sessions with behaviour data in the last {days} days.")
    return {"findings": out, "checked": sorted(checked), "notes": notes}
