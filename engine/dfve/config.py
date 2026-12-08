"""Engine settings, read once from the environment (or engine/.env on the VPS)."""
from __future__ import annotations

import os
from pathlib import Path


def _load_env_file() -> None:
    # Minimal KEY=VALUE loader so the VPS needs no extra dependency.
    # Variables already in the environment win over the file.
    path = Path(os.environ.get("DFVE_ENV_FILE") or Path(__file__).resolve().parent.parent / ".env")
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_env_file()

MONGODB_URI = os.environ.get("MONGODB_URI", "")
MONGODB_DB = os.environ.get("MONGODB_DB", "drfizz")
DATAFORSEO_LOGIN = os.environ.get("DATAFORSEO_LOGIN", "")
DATAFORSEO_PASSWORD = os.environ.get("DATAFORSEO_PASSWORD", "")
ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
COPY_MODEL = os.environ.get("DFVE_COPY_MODEL", "claude-opus-5-5")
EXTRACT_MODEL = os.environ.get("DFVE_EXTRACT_MODEL", "claude-haiku-5-5")
DATA_DIR = Path(os.environ.get("DFVE_DATA_DIR", "/var/lib/dfve"))

# Must match src/lib/plugin/budget.js (DEFAULT_CAP_USD).
DEFAULT_CAP_USD = 10.0

LEASE_SECONDS = 300
HEARTBEAT_SECONDS = 60
MAX_ATTEMPTS = 3
REANALYZE_DAYS = 7

MAX_PAGES = int(os.environ.get("DFVE_MAX_PAGES", "500"))
CRAWL_WORKERS = 4
# Headless Chromium render for pages flagged needs_render (Python Playwright, optional).
RENDER_MAX = int(os.environ.get("DFVE_RENDER_MAX", "25"))
RENDER_TIMEOUT_MS = 20_000
# Blog listing pages followed through rel=next / page 2, 3 ... links.
PAGINATION_MAX = int(os.environ.get("DFVE_PAGINATION_MAX", "20"))
USER_AGENT = "DoctorFizzBot/1.0 (+https://app.doctorfizz.com)"
