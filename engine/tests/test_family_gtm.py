"""gtm family: Tag Manager live version vs the crawled pages and the GA4 property (no network, no database)."""
import re
from datetime import datetime, timezone

from dfve import crawl
from dfve.families import gtm
from _family_ctx import mkctx, page, run

DASH = re.compile("[–—]")
PUB = "GTM-AB12CD"


def tag(name, type_="googtag", mid="G-AAA111", paused=False, triggers=("All Pages",)):
    t = {"tag_id": name, "name": name, "type": type_, "paused": paused, "firing_triggers": list(triggers)}
    if type_ in ("googtag", "gaawc", "gaawe"):
        t.update(measurement_id=mid if mid and mid.startswith("G-") else None, google_tag_id=mid, measurement_id_ref=None if mid else "{{Lookup}}")
    return t


def snap(tags=(), unpublished=0, **extra):
    s = {"site_id": "t", "status": "ok", "public_id": PUB, "container_id": "9", "account_id": "1", "live_version_id": "12", "live_version_name": "v12",
         "tags": list(tags), "tag_count": len(tags), "paused_count": sum(1 for t in tags if t.get("paused")), "unpublished_changes": unpublished,
         "workspaces": [{"workspace_id": "3", "name": "Default Workspace", "changes": unpublished, "conflicts": 0}], "created_at": datetime.now(timezone.utc)}
    s.update(extra)
    return s


def ctx(pages, s, ga4_ids=("G-AAA111",)):
    c = mkctx(pages)
    c["gtm"] = s
    c["ga4"] = {"property": "123", "measurement_ids": list(ga4_ids)} if ga4_ids is not None else None
    return c


def fired(res):
    return {f["rule_id"]: f for f in res["findings"]}


def test_extract_tag_ids_from_server_html():
    html = ("<script>(function(w,d,s,l,i){})(window,document,'script','dataLayer','GTM-AB12CD');</script>"
            '<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-AB12CD"></iframe></noscript>'
            '<script async src="https://www.googletagmanager.com/gtag/js?id=G-AAA111"></script>'
            "<script>gtag('config', 'G-AAA111'); gtag('config','AW-99'); gtag(\"config\", \"GT-XY12\")</script><p>GTM-INTEXT is prose</p>")
    assert crawl.extract_tag_ids(html) == {"gtm_ids": ["GTM-AB12CD"], "gtag_ids": ["G-AAA111", "GT-XY12"]}
    p = crawl.parse_page("https://acme.test/", "https://acme.test/", "<html><head>" + html + "</head><body><p>hi</p></body></html>", "acme.test")
    assert p["gtm_ids"] == ["GTM-AB12CD"] and p["gtag_ids"] == ["G-AAA111", "GT-XY12"]


def test_render_keeps_server_html_tag_ids():
    p = {"url": "https://acme.test/x/", "final_url": "https://acme.test/x/", "status": 200, "needs_render": True, "word_count": 3,
         "gtm_ids": ["GTM-AB12CD"], "gtag_ids": []}
    rendered = "<html><body>" + "<p>word</p>" * 80 + '<script src="https://www.googletagmanager.com/gtag/js?id=G-AAA111"></script></body></html>'
    crawl.render_flagged([p], "acme.test", 1, renderer=lambda urls: {u: {"html": rendered} for u in urls})
    assert p["rendered"] and p["gtag_ids"] == [] and p["gtm_ids"] == ["GTM-AB12CD"], "a gtag injected by GTM is not counted as hard coded"


def test_skips_without_snapshot():
    res = run(gtm, "gtm", ctx([page("/")], None))
    assert res["status"]["gtm"]["status"] == "skipped" and not res["findings"]


def test_clean_setup_fires_nothing_and_checks_everything():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=[]), page("/a/", gtm_ids=[PUB], gtag_ids=[])]
    res = run(gtm, "gtm", ctx(pages, snap([tag("GA4")])))
    assert res["status"]["gtm"]["status"] == "ok" and res["findings"] == []
    assert res["checked"]["gtm"] == {"gtm.container_missing", "gtm.container_partial", "gtm.ga4_tag_missing", "gtm.ga4_id_mismatch",
                                     "gtm.ga4_duplicate", "gtm.unpublished_changes", "gtm.paused_tags"}


def test_container_missing_and_partial():
    res = run(gtm, "gtm", ctx([page("/", gtm_ids=["GTM-OTHER1"], gtag_ids=[])], snap([tag("GA4")])))
    f = fired(res)["gtm.container_missing"]
    assert "GTM-OTHER1" in f["problem"] and f["evidence"]["metrics"]["pages_with_container"] == 0 and f["priority"] == 1
    res = run(gtm, "gtm", ctx([page("/", gtm_ids=[PUB], gtag_ids=[]), page("/landing/", gtm_ids=[], gtag_ids=[])], snap([tag("GA4")])))
    f = fired(res)["gtm.container_partial"]
    assert f["evidence"]["metrics"]["pages_missing"] == ["https://acme.test/landing/"] and "1 of 2" in f["problem"]


def test_old_crawl_without_tag_ids_does_not_check_the_container():
    res = run(gtm, "gtm", ctx([page("/")], snap([tag("GA4")])))
    assert "gtm.container_missing" not in res["checked"]["gtm"] and not res["findings"]
    assert any("no tag ids" in n for n in res["notes"])


def test_ga4_tag_missing():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=[])]
    res = run(gtm, "gtm", ctx(pages, snap([tag("Ads", "awct", None)])))
    f = fired(res)["gtm.ga4_tag_missing"]
    assert "(G-AAA111)" in f["fix"] and "v12" in f["problem"]
    # a paused GA4 tag does not count as present
    assert "gtm.ga4_tag_missing" in fired(run(gtm, "gtm", ctx(pages, snap([tag("GA4", paused=True)]))))
    # a hard coded gtag on the page counts as present
    assert "gtm.ga4_tag_missing" not in fired(run(gtm, "gtm", ctx([page("/", gtm_ids=[PUB], gtag_ids=["G-AAA111"])], snap([]))))


def test_ga4_id_mismatch_and_unknown_property():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=[])]
    f = fired(run(gtm, "gtm", ctx(pages, snap([tag("GA4", mid="G-ZZZ999")]))))["gtm.ga4_id_mismatch"]
    assert "G-ZZZ999" in f["problem"] and "G-AAA111" in f["fix"] and f["evidence"]["metrics"]["expected"] == ["G-AAA111"]
    res = run(gtm, "gtm", ctx(pages, snap([tag("GA4", mid="G-ZZZ999")]), ga4_ids=None))
    assert "gtm.ga4_id_mismatch" not in res["checked"]["gtm"] and "gtm.ga4_id_mismatch" not in fired(res)
    # a tag whose ID is a variable that is not a constant: destination unknown, no mismatch claimed
    res = run(gtm, "gtm", ctx(pages, snap([tag("GA4", mid="G-ZZZ999"), tag("GA4 lookup", mid=None)])))
    assert "gtm.ga4_id_mismatch" not in fired(res)


def test_ga4_duplicate_gtm_and_hardcoded():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=["G-AAA111"]), page("/a/", gtm_ids=[PUB], gtag_ids=[])]
    f = fired(run(gtm, "gtm", ctx(pages, snap([tag("GA4")]))))["gtm.ga4_duplicate"]
    d = f["evidence"]["metrics"]["duplicates"]
    assert d == [{"measurement_id": "G-AAA111", "kind": "gtm_and_gtag", "tags": ["GA4"], "pages": ["https://acme.test/"]}]
    assert not DASH.search(f["problem"] + f["fix"])


def test_ga4_duplicate_two_gtm_tags_only_on_shared_trigger():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=[])]
    f = fired(run(gtm, "gtm", ctx(pages, snap([tag("Google tag"), tag("GA4 config", "gaawc")]))))
    assert f["gtm.ga4_duplicate"]["evidence"]["metrics"]["duplicates"][0]["kind"] == "gtm_tags"
    f = fired(run(gtm, "gtm", ctx(pages, snap([tag("Google tag"), tag("Blog only", "gaawc", triggers=("Blog pages",))]))))
    assert "gtm.ga4_duplicate" not in f


def test_unpublished_and_paused():
    pages = [page("/", gtm_ids=[PUB], gtag_ids=[])]
    f = fired(run(gtm, "gtm", ctx(pages, snap([tag("GA4"), tag("Old pixel", "html", None, paused=True)], unpublished=4))))
    assert "4 change(s)" in f["gtm.unpublished_changes"]["problem"] and "Default Workspace (4)" in f["gtm.unpublished_changes"]["problem"]
    assert f["gtm.paused_tags"]["evidence"]["metrics"]["paused_tags"] == ["Old pixel"]
    res = run(gtm, "gtm", ctx(pages, snap([tag("GA4")], unpublished=None, workspaces=None, workspaces_error="Tag Manager workspaces: quota")))
    assert "gtm.unpublished_changes" not in res["checked"]["gtm"] and any("could not be read" in n for n in res["notes"])


def test_ga4_tag_missing_needs_the_pages():
    # Old crawl without tag ids: a hard coded gtag.js cannot be ruled out, so "missing" is not checked.
    res = run(gtm, "gtm", ctx([page("/")], snap([tag("Ads", "awct", None)])))
    assert "gtm.ga4_tag_missing" not in fired(res) and "gtm.ga4_tag_missing" not in res["checked"]["gtm"]
    assert any("GA4 tag on the site not checked" in n for n in res["notes"])


# ---------------- database (drfizz_paritytest) ----------------

def test_build_ctx_uses_only_the_chosen_container():
    from dfve import families
    from dfve.db import col
    sid = "gtm-ctx-test"
    site = {"site_id": sid, "host": "acme-gtm.test"}

    def wipe():
        for c in ("ve_connections", "ve_gtm_snapshots"):
            col(c).delete_many({"site_id": sid})
    wipe()
    try:
        now = datetime.now(timezone.utc)
        col("ve_gtm_snapshots").insert_one({**snap([tag("GA4")]), "site_id": sid, "created_at": now})
        crawl_doc = {"pages": [], "base": "https://acme-gtm.test/"}
        assert families.build_ctx(site, crawl_doc)["gtm"] is None, "no Google connection"
        col("ve_connections").insert_one({"site_id": sid, "provider": "google", "status": "connected", "updated_at": now,
                                          "gtm": {"account_id": "1", "container_id": "9", "public_id": PUB}})
        assert families.build_ctx(site, crawl_doc)["gtm"]["public_id"] == PUB
        col("ve_connections").update_one({"site_id": sid}, {"$set": {"gtm": None}})
        assert families.build_ctx(site, crawl_doc)["gtm"] is None, "container cleared: old snapshot is not used"
        col("ve_connections").update_one({"site_id": sid}, {"$set": {"gtm": {"account_id": "1", "container_id": "77", "public_id": "GTM-NEW1"}}})
        assert families.build_ctx(site, crawl_doc)["gtm"] is None, "other container chosen: wait for its own pull"
    finally:
        wipe()


def test_weekly_pull_runs_for_a_container_without_gsc_or_ga4():
    from dfve import google_pull
    from dfve.db import col
    sid = "gtm-pull-test"
    col("ve_connections").delete_many({"site_id": sid})
    try:
        col("ve_connections").insert_one({"site_id": sid, "provider": "google", "status": "choose_property", "gtm": None})
        assert not google_pull.connected(sid)
        col("ve_connections").update_one({"site_id": sid}, {"$set": {"gtm": {"container_id": "9", "public_id": PUB}}})
        assert google_pull.connected(sid)
    finally:
        col("ve_connections").delete_many({"site_id": sid})
