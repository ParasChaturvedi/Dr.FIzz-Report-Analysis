"""QA F-05 (2026-12-14): a throttled 5xx/429 answer is asked again before it is stored as the page's status.
Pure: an httpx MockTransport, no database and no network."""
import httpx

from dfve import crawl


def _client(answers):
    calls = {}

    def handler(req):
        k = str(req.url)
        calls[k] = calls.get(k, 0) + 1
        seq = answers[k]
        st = seq[min(calls[k], len(seq)) - 1]
        return httpx.Response(st, headers={"content-type": "text/html"}, text="<html><head><title>t</title></head><body>ok</body></html>")

    return httpx.Client(transport=httpx.MockTransport(handler)), calls


def test_transient_500_then_200_is_stored_as_200(monkeypatch):
    monkeypatch.setattr(crawl, "TRANSIENT_WAIT_S", 0)
    c, calls = _client({"https://x.test/work/": [500, 200]})
    rec = crawl.fetch_page(c, "https://x.test/work/", "x.test")
    assert rec["status"] == 200 and calls["https://x.test/work/"] == 2


def test_repeated_500_is_kept(monkeypatch):
    monkeypatch.setattr(crawl, "TRANSIENT_WAIT_S", 0)
    c, calls = _client({"https://x.test/bad/": [500]})
    assert crawl.fetch_page(c, "https://x.test/bad/", "x.test")["status"] == 500
    assert calls["https://x.test/bad/"] == 1 + crawl.TRANSIENT_RETRIES


def test_head_status_retries_throttle(monkeypatch):
    monkeypatch.setattr(crawl, "TRANSIENT_WAIT_S", 0)
    c, _ = _client({"https://x.test/track/": [429, 503, 200]})
    assert crawl.head_status(c, "https://x.test/track/") == 200


def test_404_is_not_retried(monkeypatch):
    monkeypatch.setattr(crawl, "TRANSIENT_WAIT_S", 0)
    c, calls = _client({"https://x.test/gone/": [404, 200]})
    assert crawl.fetch_page(c, "https://x.test/gone/", "x.test")["status"] == 404 and calls["https://x.test/gone/"] == 1
