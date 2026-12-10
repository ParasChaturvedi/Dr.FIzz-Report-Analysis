import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

# Tests only ever touch a test database of their own (ENG-23): drfizz_paritytest_<pid>, dropped when the session
# ends, so two test sessions at once (and fixed site ids such as engine-test-*) never see each other's data.
TEST_DB_PREFIX = "drfizz_paritytest_"
TEST_DB = f"{TEST_DB_PREFIX}{os.getpid()}"
os.environ["MONGODB_DB"] = TEST_DB
os.environ["ANTHROPIC_API_KEY"] = ""
os.environ["DATAFORSEO_LOGIN"] = ""
os.environ["DFVE_ENV_FILE"] = "/nonexistent"
env = Path("/Users/paraschaturvedi/dev/drfizz/.env.local")
if env.is_file() and "MONGODB_URI" not in os.environ:
    for line in env.read_text().splitlines():
        if line.startswith("MONGODB_URI="):
            os.environ["MONGODB_URI"] = line.split("=", 1)[1].strip().strip('"').strip("'")

LONG = "word " * 400
SITE = {
    "/robots.txt": ("text/plain", "User-agent: *\nDisallow: /private/\nSitemap: http://127.0.0.1:{port}/sitemap.xml\n"),
    "/sitemap.xml": ("application/xml", """<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>http://127.0.0.1:{port}/</loc></url><url><loc>http://127.0.0.1:{port}/a/</loc></url>
<url><loc>http://127.0.0.1:{port}/b/</loc></url><url><loc>http://127.0.0.1:{port}/gone/</loc></url>
<url><loc>http://127.0.0.1:{port}/private/x/</loc></url><url><loc>http://127.0.0.1:{port}/hidden/</loc></url></urlset>"""),
    "/": ("text/html", '<html lang="en"><head><title>Acme Widgets: handmade widgets for every home workshop</title><meta name="viewport" content="width=device-width">'
          '<meta name="description" content="Acme makes handmade widgets for workshops and studios, built to last for decades and repaired for free whenever they break.">'
          '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme"}</script></head>'
          '<body><h1>Acme Widgets</h1><a href="/a/">A</a><a href="/b/">B</a><a href="/broken-link/">x</a><img src="x.png">' + LONG + "</body></html>"),
    "/a/": ("text/html", "<html><head><title>Same</title></head><body><h1>A</h1><h1>A2</h1>short page</body></html>"),
    "/b/": ("text/html", "<html><head><title>Same</title></head><body>no heading " + LONG + "</body></html>"),
    "/hidden/": ("text/html", '<html><head><title>Hidden page title here ok fine</title><meta name="robots" content="noindex"></head><body><h1>H</h1>' + LONG + "</body></html>"),
}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        port = self.server.server_address[1]
        path = self.path.split("?")[0]
        if path not in SITE:
            self.send_response(404); self.end_headers(); return
        ctype, body = SITE[path]
        data = body.replace("{port}", str(port)).encode()
        self.send_response(200)
        self.send_header("content-type", ctype + "; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        if not head:
            self.wfile.write(data)


@pytest.fixture(scope="session", autouse=True)
def _session_db():
    """The session's own database is dropped at the end. Only a database named drfizz_paritytest_<pid> is ever
    dropped (never the production db "drfizz", never the shared drfizz_paritytest). Indexes are not made here:
    some tests store repeated legacy rows on purpose, which a unique index would refuse."""
    from dfve import config, db
    assert config.MONGODB_DB == TEST_DB and TEST_DB.startswith(TEST_DB_PREFIX), config.MONGODB_DB
    yield TEST_DB
    try:
        if config.MONGODB_DB == TEST_DB and TEST_DB.startswith(TEST_DB_PREFIX):
            db.client().drop_database(TEST_DB)
    except Exception:  # noqa: BLE001
        pass


@pytest.fixture(scope="session")
def fake_site():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


@pytest.fixture(autouse=True)
def _fresh_paid_cache():
    """The monthly paid-call cache (ve_paid_cache) is per site and month: every test starts without the
    entries of the test sites (all named engine-test-*), so one test's cached result never feeds another."""
    from dfve.db import col
    q = {"site_id": {"$regex": "^engine-test"}}
    col("ve_paid_cache").delete_many(q)
    yield
    col("ve_paid_cache").delete_many(q)
