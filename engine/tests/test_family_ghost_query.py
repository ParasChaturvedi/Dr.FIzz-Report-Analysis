"""ghost_query family: realistic GSC query x page rows against an in-memory crawl."""
from dfve.families import ghost_query as gq

from _family_ctx import BASE, mkctx, page, run

U = BASE.rstrip("/")

PAGES = [
    page("/", title="Acme Bookkeeping | Online bookkeeping for small business", h1=["Online bookkeeping for small business"],
         h2=["Our services", "Pricing"], paras=[{"text": "Acme keeps your books up to date every month. We handle payroll and VAT returns."}]),
    page("/services/payroll/", title="Payroll services for small business", h1=["Payroll services"],
         h2=["What is included"], paras=[{"text": "We run payroll every month and file the returns for you."}]),
    page("/blog/vat-returns-guide/", title="VAT returns: a complete guide", h1=["How to file VAT returns"],
         h2=["VAT return deadlines", "VAT penalties"], paras=[{"text": "A VAT return reports the VAT you charged and paid in a period."}]),
]


def rows_for(query, page_path, *, impressions, position, clicks=0, extra_pages=()):
    out = [{"query": query, "page": U + page_path, "clicks": clicks, "impressions": impressions, "position": position}]
    for p, imp, pos in extra_pages:
        out.append({"query": query, "page": U + p, "clicks": 0, "impressions": imp, "position": pos})
    return out


def filler(n=60):
    """Rows of page 2 queries that never qualify (position 15), so the snapshot is not thin."""
    return [{"query": f"acme filler {i}", "page": U + "/", "clicks": 0, "impressions": 6, "position": 15.0} for i in range(n)]


def ctx_with(rows, *, pages=PAGES, profile=None, meta=None):
    ctx = mkctx(pages, profile=profile or {"brand_name": "Acme Bookkeeping"})
    ctx["gsc"] = {"_id": "snap1", "status": "ok", "window_days": 90, "country": {"code": "gbr"},
                  "ghost_rows": rows, "ghost_meta": meta or {"window_days": 90, "cut_reason": None}}
    return ctx


def findings(ctx):
    res = run(gq, "ghost_query", ctx)
    return res, [f for f in res["findings"] if f["rule_family"] == "ghost_query"]


def test_mismatch_true_new_page():
    rows = filler() + rows_for("invoice template uk", "/", impressions=420, position=27.4, clicks=1)
    res, fs = findings(ctx_with(rows))
    assert res["status"]["ghost_query"]["status"] == "ok"
    assert len(fs) == 1
    f = fs[0]
    m = f["evidence"]["metrics"]
    assert f["rule_id"] == "ghost_query.new_page"
    assert f["query"] == "invoice template uk" and f["url"] == U + "/"
    assert m["kind"] == "new_page" and m["impressions"] == 420 and m["position"] == 27.4
    assert m["proposed"] == {"title": "Invoice template uk", "slug": "invoice-template-uk", "anchor": "invoice template uk"}
    assert "invoice" in m["mismatch_reason"] and m["best_page"] is None and m["confidence"] == "high"
    assert m["opportunity"] > 0
    assert "—" not in f["problem"] and "–" not in f["fix"]


def test_mismatch_false_when_page_is_about_query():
    rows = filler() + rows_for("payroll services small business", "/services/payroll/", impressions=300, position=24.0)
    res, fs = findings(ctx_with(rows))
    assert fs == []
    assert "ghost_query.new_page" in res["checked"]["ghost_query"]  # can resolve an older rec


def test_exists_elsewhere_links_instead_of_new_page():
    # Google picks the home page, but the VAT guide already covers the search.
    rows = filler() + rows_for("vat returns deadlines", "/", impressions=250, position=31.0)
    _, fs = findings(ctx_with(rows))
    assert len(fs) == 1
    assert fs[0]["rule_id"] == "ghost_query.link_existing"
    m = fs[0]["evidence"]["metrics"]
    assert m["kind"] == "link_existing" and m["best_page"] == U + "/blog/vat-returns-guide/"


def test_cluster_near_duplicates_one_rec():
    rows = filler() + rows_for("invoice template uk", "/", impressions=400, position=26.0) \
        + rows_for("uk invoice templates", "/", impressions=120, position=33.0) \
        + rows_for("invoice template", "/", impressions=90, position=29.0) \
        + rows_for("mileage allowance rates", "/", impressions=80, position=41.0)
    _, fs = findings(ctx_with(rows))
    by_q = {f["query"]: f["evidence"]["metrics"] for f in fs}
    assert set(by_q) == {"invoice template uk", "mileage allowance rates"}
    members = [c["query"] for c in by_q["invoice template uk"]["cluster"]]
    assert members[0] == "invoice template uk" and set(members) == {"invoice template uk", "uk invoice templates", "invoice template"}
    assert by_q["invoice template uk"]["impressions"] == 610
    # ranked by opportunity: the bigger cluster first
    assert fs[0]["query"] == "invoice template uk"


def test_brand_queries_excluded():
    rows = filler() + rows_for("acme bookkeeping reviews", "/services/payroll/", impressions=500, position=25.0) \
        + rows_for("acmebookkeeping login", "/services/payroll/", impressions=300, position=22.0)
    res, fs = findings(ctx_with(rows))
    assert fs == []
    assert res["status"]["ghost_query"]["status"] != "skipped"  # real data, no ghosts: ran, empty


def test_thin_data_empty_state():
    rows = rows_for("invoice template uk", "/", impressions=420, position=27.4)
    res, fs = findings(ctx_with(rows))
    assert fs == [] and res["status"]["ghost_query"]["status"] == "skipped"
    assert res["status"]["ghost_query"]["note"] == "Not enough Search Console data yet."


def test_not_connected_and_old_snapshot():
    ctx = mkctx(PAGES)
    res, _ = findings(ctx)
    assert "not connected" in res["status"]["ghost_query"]["note"]
    ctx["gsc"] = {"status": "ok", "top_queries": []}
    res, _ = findings(ctx)
    assert res["status"]["ghost_query"]["note"] == "Needs a fresh Search Console pull."


def test_position_and_impression_thresholds():
    rows = filler() + rows_for("invoice template uk", "/", impressions=400, position=19.5) \
        + rows_for("mileage allowance rates", "/", impressions=19, position=40.0) \
        + rows_for("cash flow forecast template", "/", impressions=20, position=20.1)
    _, fs = findings(ctx_with(rows))
    assert [f["query"] for f in fs] == ["cash flow forecast template"]
    ctx = ctx_with(rows)
    ctx["ruleset"]["families"]["ghost_query"]["thresholds"]["min_position"] = 15
    _, fs = findings(ctx)
    assert {f["query"] for f in fs} == {"invoice template uk", "cash flow forecast template"}


def test_picked_page_is_top_by_impressions_and_off_site_ignored():
    rows = filler() + rows_for("invoice template uk", "/services/payroll/", impressions=60, position=28.0,
                               extra_pages=[("/", 200, 25.0)]) \
        + [{"query": "mileage allowance rates", "page": "https://other.test/x", "clicks": 0, "impressions": 300, "position": 30.0}]
    _, fs = findings(ctx_with(rows))
    assert [f["url"] for f in fs] == [U + "/"]


def test_deterministic():
    rows = filler() + rows_for("invoice template uk", "/", impressions=400, position=26.0) \
        + rows_for("uk invoice templates", "/", impressions=120, position=33.0) \
        + rows_for("vat returns deadlines", "/", impressions=250, position=31.0)
    a = findings(ctx_with(rows))[1]
    b = findings(ctx_with(list(reversed(rows))))[1]
    strip = lambda fs: [(f["rule_id"], f["query"], f["evidence"]["metrics"]["impressions"], f["evidence"]["metrics"]["cluster"]) for f in fs]
    assert strip(a) == strip(b)


def test_stem_and_slug():
    assert gq.stem("templates") == gq.stem("template")
    assert gq.stem("returns") == gq.stem("return")
    assert gq.slugify("Café invoice: UK 2026!") == "cafe-invoice-uk-2026"
