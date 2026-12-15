#!/bin/sh
# Report only (row 6): can the engine venv launch Playwright Chromium for the render crawl?
# Run on the VPS as root: sh /opt/dfve-engine/deploy/check-chromium.sh   (changes nothing)
PY=/opt/dfve-engine/.venv/bin/python
[ -x "$PY" ] || { echo "no venv python at $PY"; exit 1; }
sudo -u dfve "$PY" - <<'PYEOF'
try:
    from playwright.sync_api import sync_playwright
except ImportError:
    print("playwright: NOT INSTALLED in the engine venv"); raise SystemExit(2)
try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        print("chromium: OK", b.version)
        b.close()
except Exception as e:
    print("chromium: CANNOT LAUNCH:", str(e).splitlines()[0][:300]); raise SystemExit(3)
PYEOF
