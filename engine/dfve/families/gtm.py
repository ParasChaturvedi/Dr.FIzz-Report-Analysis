"""Google Tag Manager (read only): the container the site connected in DoctorFizz,
checked against what the crawl saw on the pages and against the GA4 property.

Data: ctx["gtm"], the newest ve_gtm_snapshots doc (weekly app pull of the live
container version and the workspace status, see src/lib/plugin/gtmSite.js);
ctx["ga4"]["measurement_ids"], the web stream measurement IDs of the connected
GA4 property (GA4 Admin API dataStreams, stored on the GA4 snapshot); and the
gtm_ids / gtag_ids the crawl took from each page's server HTML (crawl.extract_tag_ids).

gtm.container_missing     the connected container id is on no crawled page
gtm.container_partial     it is on some crawled pages but not all
gtm.ga4_tag_missing       no active GA4 or Google tag in the live version and no gtag.js G- id on any page
gtm.ga4_id_mismatch       the G- ids the site sends to are not the connected property's
gtm.ga4_duplicate         one G- id sent twice: two active GTM tags on overlapping triggers,
                          or a GTM tag plus a hard coded gtag.js on the same page
gtm.unpublished_changes   workspace changes not published
gtm.paused_tags           paused tags in the live version

A rule runs only when its data is there; the others are left out of "checked" so
they resolve nothing. Skipped when Tag Manager is not connected."""
from __future__ import annotations

from .. import families as fw

NAME = "gtm"


def _f(ctx, rule_id, url, metrics, **values):
    return fw.finding_from_spec(ctx, NAME, rule_id, url, metrics=metrics, **values)


def _list(items, n):
    items = list(items)
    more = f" and {len(items) - n} more" if len(items) > n else ""
    return ", ".join(str(x) for x in items[:n]) + more


def evaluate(ctx: dict):
    snap = ctx.get("gtm")
    if not snap:
        raise fw.Skip("Tag Manager is not connected for this site, or it has no pull from the last 8 days.")
    t = fw.section(ctx, NAME).get("thresholds") or {}
    n = int(t.get("max_listed") or 10)
    pub = snap.get("public_id")
    base = ctx.get("base") or next((p.get("url") for p in ctx.get("ok_pages") or []), None)
    version = snap.get("live_version_name") or (f"#{snap['live_version_id']}" if snap.get("live_version_id") else "(none published)")
    findings, checked, notes = [], [], []

    # ---- the container on the site (needs a crawl that read tag ids) ----
    pages = [p for p in ctx.get("ok_pages") or [] if isinstance(p.get("gtm_ids"), list)]
    with_c = [p for p in pages if pub and pub in p["gtm_ids"]]
    if pages and pub:
        checked += ["gtm.container_missing", "gtm.container_partial"]
        if not with_c:
            other = sorted({g for p in pages for g in p["gtm_ids"]})
            note = f"Containers found instead: {_list(other, n)}." if other else "No Tag Manager container was found."
            findings.append(_f(ctx, "gtm.container_missing", base, {"public_id": pub, "pages_checked": len(pages), "pages_with_container": 0,
                                                                     "other_containers": other}, public_id=pub, pages_checked=len(pages), found_note=note))
        elif len(with_c) < len(pages):
            have = {id(p) for p in with_c}
            missing = [p.get("final_url") or p["url"] for p in pages if id(p) not in have]
            findings.append(_f(ctx, "gtm.container_partial", base, {"public_id": pub, "pages_checked": len(pages), "pages_with_container": len(with_c),
                                                                     "pages_missing": missing[:50]},
                               public_id=pub, pages_with=len(with_c), pages_checked=len(pages), pages=_list(missing, n)))
    else:
        notes.append("Container on the site not checked: the crawl has no tag ids yet (it is read from the next crawl)." if pub else
                     "Container on the site not checked: the snapshot has no container id.")

    # ---- GA4 ----
    types = set(t.get("ga4_tag_types") or ["gaawc", "googtag"])
    tags = list(snap.get("tags") or [])
    ga4_tags = [x for x in tags if x.get("type") in types and not x.get("paused")]
    gtm_ids = {x["measurement_id"] for x in ga4_tags if x.get("measurement_id")}
    # A tag whose ID is a GT- Google tag or a variable that is not a constant: its GA4 destination is unknown.
    unknown = [x for x in ga4_tags if not x.get("measurement_id")]
    page_g = {g for p in pages for g in p.get("gtag_ids") or [] if g.startswith("G-")}
    page_gt = {g for p in pages for g in p.get("gtag_ids") or [] if g.startswith("GT-")}

    # "Missing" needs the pages too (a hard coded gtag.js counts); without tag ids from the crawl it is not checked.
    if pages:
        checked.append("gtm.ga4_tag_missing")
    elif not gtm_ids and not unknown:
        notes.append("GA4 tag on the site not checked: the crawl has no tag ids yet (it is read from the next crawl).")
    if pages and not gtm_ids and not unknown and not page_g and not page_gt:
        expected = (ctx.get("ga4") or {}).get("measurement_ids") or []
        findings.append(_f(ctx, "gtm.ga4_tag_missing", base, {"public_id": pub, "live_version_id": snap.get("live_version_id"),
                                                               "ga4_tags_active": 0, "pages_checked": len(pages), "expected_measurement_ids": expected},
                           public_id=pub, version=version, expected_note=f" ({_list(expected, n)})" if expected else ""))

    expected = set((ctx.get("ga4") or {}).get("measurement_ids") or [])
    found = gtm_ids | page_g
    if expected:
        checked.append("gtm.ga4_id_mismatch")
        if found and not (found & expected) and not unknown and not page_gt:
            prop = (ctx.get("ga4") or {}).get("property")
            findings.append(_f(ctx, "gtm.ga4_id_mismatch", base, {"found_in_gtm": sorted(gtm_ids), "found_on_pages": sorted(page_g),
                                                                   "expected": sorted(expected), "ga4_property": prop},
                               found=_list(sorted(found), n), expected=_list(sorted(expected), n), property=prop or "unknown"))
    else:
        notes.append("GA4 measurement ID check not run: the GA4 property's measurement ID is not known (GA4 not connected, or its data streams could not be read).")

    checked.append("gtm.ga4_duplicate")
    items, dup = [], []
    for mid in sorted(gtm_ids):
        same = [x for x in ga4_tags if x.get("measurement_id") == mid]
        overlap = [(a, b) for i, a in enumerate(same) for b in same[i + 1:] if set(a.get("firing_triggers") or []) & set(b.get("firing_triggers") or [])]
        if overlap:
            names = sorted({x.get("name") or "?" for pair in overlap for x in pair})
            items.append(f"{mid} in {len(names)} Tag Manager tags on the same trigger ({_list(names, n)})")
            dup.append({"measurement_id": mid, "kind": "gtm_tags", "tags": names})
        both = [p.get("final_url") or p["url"] for p in with_c if mid in (p.get("gtag_ids") or [])]
        if both:
            names = sorted({x.get("name") or "?" for x in same})
            items.append(f"{mid} in the Tag Manager tag {_list(names, n)} and in a hard coded gtag.js on {len(both)} page(s) ({_list(both, n)})")
            dup.append({"measurement_id": mid, "kind": "gtm_and_gtag", "tags": names, "pages": both[:50]})
    if items:
        findings.append(_f(ctx, "gtm.ga4_duplicate", base, {"duplicates": dup}, items="; ".join(items)))

    if snap.get("unpublished_changes") is None:
        notes.append("Unpublished changes not checked: the workspace status could not be read." if snap.get("workspaces_error") or snap.get("workspaces") is not None
                     else "Unpublished changes not checked: no workspace status in the snapshot.")
    else:
        checked.append("gtm.unpublished_changes")
        count = int(snap["unpublished_changes"])
        if count >= int(t.get("min_unpublished_changes") or 1):
            ws = [w for w in snap.get("workspaces") or [] if w.get("changes")]
            findings.append(_f(ctx, "gtm.unpublished_changes", base, {"unpublished_changes": count, "workspaces": ws},
                               count=count, workspaces=_list([f'{w.get("name") or w.get("workspace_id")} ({w["changes"]})' for w in ws], n)))

    checked.append("gtm.paused_tags")
    paused = [x.get("name") or "?" for x in tags if x.get("paused")]
    if paused:
        findings.append(_f(ctx, "gtm.paused_tags", base, {"paused_tags": paused[:50], "live_version_id": snap.get("live_version_id")},
                           count=len(paused), tags=_list(paused, n)))

    if snap.get("no_live_version"):
        notes.append(f"Container {pub} has no published version.")
    return {"findings": findings, "checked": checked, "notes": notes}
