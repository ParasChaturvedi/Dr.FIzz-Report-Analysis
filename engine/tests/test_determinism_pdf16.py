"""PDF-16: repeat-run determinism. The core rules (rules.evaluate) and every rule family
(families.run_families) run twice on the same crawl with a fresh ctx each time, reading the
same stored data, and must give the same findings (rule_id, url, evidence) in the same order.

The crawl is a real crawl of a small local site (pages, a CSV data file, a broken link) and the
stored data (business profile, keyword set, prompt set, targets, AI answer runs) sits in the
test database only. Runs are repeated in this process and in two child processes with
different PYTHONHASHSEED values, so any order that comes from set or dict hashing shows up."""
import json
import os
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from bson import ObjectId

from dfve import crawl, families, rules
from dfve.db import col

ENGINE = Path(__file__).resolve().parents[1]
LONG = " ".join(f"Payroll word{i} for small firms in the UK." for i in range(60))
CAPTURED = datetime(2026, 11, 3, 9, 0, tzinfo=timezone.utc)


def _html(title, body, *, desc=None, schema=None, extra_head=""):
    s = f'<script type="application/ld+json">{json.dumps(schema)}</script>' if schema else ""
    d = f'<meta name="description" content="{desc}">' if desc else ""
    return f'<html lang="en"><head><title>{title}</title>{d}{s}{extra_head}</head><body>{body}</body></html>'


SITE = {
    "/robots.txt": ("text/plain", "User-agent: *\nDisallow: /private/\nSitemap: {base}/sitemap.xml\n"),
    "/sitemap.xml": ("application/xml", '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                     + "".join(f"<url><loc>{{base}}{p}</loc><lastmod>2024-01-0{i + 1}</lastmod></url>"
                               for i, p in enumerate(["/", "/pricing/", "/about/", "/blog/payroll-guide-2023/", "/services/", "/private/x/"]))
                     + "</urlset>"),
    "/": ("text/html", _html(
        "Acenteus payroll bureau for UK small firms", "<header><nav><a href='/pricing/'>Pricing</a><a href='/about/'>About</a></nav></header>"
        f"<main><h1>Payroll for UK small firms</h1><p>Acenteus CCA has run payroll since 2019. {LONG}</p>"
        "<p>We cut payroll errors by 87% for 300 clients.</p><a href='/missing-page/'>Old link</a>"
        "<a href='/files/compare.csv'>Compare providers</a></main><footer>&copy; 2026 Acenteus Global Ltd</footer>",
        desc="Acenteus runs payroll for UK small firms.",
        schema={"@context": "https://schema.org", "@type": "Organization", "name": "Payroll Experts"})),
    "/pricing/": ("text/html", _html(
        "Pricing", f"<main><h1>Pricing</h1><h1>Plans</h1><p>{LONG}</p><table><tr><th>Provider</th><th>Price</th></tr>"
        "<tr><td>AcenteusCCA</td><td>£5</td></tr><tr><td>Rival</td><td>£6</td></tr></table>"
        "<p>Prices start at £5 per payslip, cheaper than 9 in 10 bureaus.</p></main>")),
    "/about/": ("text/html", _html(
        "About Acenteus-Global Ltd", f"<main><h1>About us</h1><p>Founded in 2015. {LONG}</p><a href='/'>Home</a></main>",
        desc="About the team.")),
    "/blog/payroll-guide-2023/": ("text/html", _html(
        "Payroll guide 2023: rates and thresholds for 2023", f"<main><article><h1>Payroll guide 2023</h1>"
        f"<p>For the 2023 tax year the rates changed. {LONG}</p><p>Studies show 62% of firms overpay.</p></article></main>")),
    "/services/": ("text/html", _html(
        "Services", "<main><h2>What we do</h2><p>Short page.</p></main>")),
    "/files/compare.csv": ("text/csv", "provider,price\nAcenteus CCA,5\nRival,6\n"),
}


class _H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        path = self.path.split("?")[0]
        if path not in SITE:
            self.send_response(404); self.end_headers(); return
        ctype, body = SITE[path]
        data = body.replace("{base}", f"http://127.0.0.1:{self.server.server_address[1]}").encode()
        self.send_response(200)
        self.send_header("content-type", ctype + "; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_HEAD = do_GET


def _store(site_id: str, base: str) -> None:
    """The stored data both runs read: profile, keyword set, prompt set and prompts, targets, AI answer runs."""
    col("ve_business_profiles").insert_one({
        "site_id": site_id, "version": 1, "brand_name": "Acenteus", "legal_name": "Acenteus Global Ltd", "old_names": ["Acenteus CCA"],
        "services": ["payroll", "bookkeeping"], "competitors": [{"name": "Wise", "domain": "wise.com"}], "countries": ["GB"]})
    col("ve_keyword_sets").insert_one({"site_id": site_id, "version": 1, "items": [
        {"keyword": "payroll bureau", "volume": 900}, {"keyword": "payroll prices uk", "volume": 300}]})
    ps = col("ve_prompt_sets").insert_one({"site_id": site_id, "version": 1, "status": "active"})
    p1, p2 = ObjectId(), ObjectId()
    col("ve_prompts").insert_many([
        {"_id": p1, "site_id": site_id, "prompt_set_version": 1, "prompt_id": "pA", "code": "P01",
         "prompt": "how much does a payroll bureau cost", "source_query": "payroll prices uk"},
        {"_id": p2, "site_id": site_id, "prompt_set_version": 1, "prompt_id": "pB", "code": "P02",
         "prompt": "best payroll bureau for small firms", "source_query": "payroll bureau"}])
    run_id = "r-" + uuid.uuid4().hex[:8]
    col("ve_targets").insert_many([
        {"site_id": site_id, "run_id": run_id, "created_at": CAPTURED, "kind": "keyword", "key": "payroll bureau", "text": "payroll bureau",
         "target_url": base + "/", "action": "optimise", "metrics": {"volume": 900}},
        {"site_id": site_id, "run_id": run_id, "created_at": CAPTURED, "kind": "keyword", "key": "payroll prices uk", "text": "payroll prices uk",
         "target_url": base + "/pricing/", "action": "optimise", "metrics": {"volume": 300}},
        {"site_id": site_id, "run_id": run_id, "created_at": CAPTURED, "kind": "prompt", "key": "pA", "text": "how much does a payroll bureau cost",
         "target_url": base + "/pricing/", "action": "optimise", "source_query": "payroll prices uk"},
        {"site_id": site_id, "run_id": run_id, "created_at": CAPTURED, "kind": "prompt", "key": "pB", "text": "best payroll bureau for small firms",
         "target_url": None, "action": "create", "source_query": "payroll bureau"}])
    answer = ("A payroll bureau usually costs between £3 and £8 per payslip.\n"
              "- Wise lists payroll at £4 a payslip ([wise.com](https://wise.com/gb/payroll-cost))\n- Agencies charge more")
    runs = []
    for pid, code, prompt in ((p1, "P01", "how much does a payroll bureau cost"), (p2, "P02", "best payroll bureau for small firms")):
        for eng in ("chatgpt", "perplexity", "gemini"):
            runs.append({"site_id": site_id, "prompt_set_version": 1, "prompt_id": pid, "prompt_code": code, "prompt": prompt, "engine": eng,
                         "cited_urls": ["https://wise.com/gb/payroll-cost", "https://www.reddit.com/r/uksmallbusiness/x"], "cited": False,
                         "has_answer": True, "answer": answer, "brands_named": ["Wise"], "cited_names": [],
                         "captured_at": CAPTURED, "week_start": CAPTURED, "month_start": datetime(2026, 11, 1, tzinfo=timezone.utc)})
    col("ve_platform_runs").insert_many(runs)


def findings_once(site_id: str, crawl_path: str) -> list[dict]:
    """One analysis pass on the stored crawl: core rules plus every family, fresh ctx, as analyze does it."""
    c = json.loads(Path(crawl_path).read_text())
    keywords = [{"keyword": "payroll bureau", "position": 14, "volume": 900, "difficulty": 20, "url": c["base"]}]
    out = rules.evaluate(c, keywords)
    ctx = families.build_ctx({"site_id": site_id, "host": c["host"], "site_url": c["base"]}, c, keywords=keywords,
                             gsc=None, ga4=None, bing=None, inventory=[], clarity=None, gtm=None)
    fam = families.run_families(ctx)
    out += fam["findings"]
    return [{"rule_id": f["rule_id"], "url": f.get("url"), "evidence": f.get("evidence")} for f in out] + \
           [{"family_status": fam["status"], "notes": fam["notes"]}]


def _canon(rows) -> str:
    """Byte stable form: dict keys sorted (key order inside a dict is not a finding difference), list order kept."""
    return json.dumps(rows, sort_keys=True, default=str)


CHILD = """
import json, sys
sys.path.insert(0, {engine!r}); sys.path.insert(0, {tests!r})
import test_determinism_pdf16 as t
print(json.dumps(t.findings_once({site_id!r}, {crawl_path!r}), sort_keys=True, default=str))
"""


@pytest.fixture()
def stored_crawl(tmp_path):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        c = crawl.crawl_site(base, max_pages=20)
    finally:
        srv.shutdown()
    assert c["status"] == "ok"
    site_id = "engine-test-pdf16-" + uuid.uuid4().hex[:8]
    _store(site_id, base)
    path = tmp_path / "crawl.json"
    path.write_text(json.dumps(c, default=str))
    return site_id, str(path)


def test_repeat_runs_give_identical_findings_in_the_same_order(stored_crawl):
    site_id, path = stored_crawl
    a, b = findings_once(site_id, path), findings_once(site_id, path)
    found = a[:-1]
    status = a[-1]["family_status"]
    # The fixture must exercise the code: core rules, brand (incl. the CSV data file) and several families fire.
    assert len(found) >= 15, len(found)
    assert {f["rule_id"].split(".")[0] for f in found} >= {"brand", "title", "h1"}, sorted({f["rule_id"] for f in found})
    assert any(f["rule_id"] == "brand.old_name" and f["url"].endswith("/files/compare.csv") for f in found)
    assert sum(1 for s in status.values() if s["status"] == "ok" and s["findings"]) >= 4, status
    assert _canon(a) == _canon(b), "same process, two passes"

    env = {k: v for k, v in os.environ.items() if k != "PYTHONHASHSEED"}
    outs = []
    for seed in ("1", "2"):
        code = CHILD.format(engine=str(ENGINE), tests=str(ENGINE / "tests"), site_id=site_id, crawl_path=path)
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ENGINE), env={**env, "PYTHONHASHSEED": seed},
                           capture_output=True, text=True, timeout=180)
        assert r.returncode == 0, r.stderr[-3000:]
        outs.append(r.stdout.strip().splitlines()[-1])
    assert outs[0] == outs[1], "two processes with different hash seeds"
    assert outs[0] == _canon(a), "child process and this process"
