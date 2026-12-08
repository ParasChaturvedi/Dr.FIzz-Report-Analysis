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

# Weekly ranks from the Itzfizz keyword rank checker (VPS worker, same env names
# the Keyword-rank-checker app uses). Either empty = the ranks job is skipped.
RANK_WORKER_URL = os.environ.get("RANK_WORKER_URL", "").strip().rstrip("/")
RANK_WORKER_SECRET = os.environ.get("RANK_WORKER_SECRET", "").strip()
# Google result pages scanned per keyword; the worker accepts 1, 2, 3, 5 or 10.
RANK_DEPTH_PAGES = int(os.environ.get("DFVE_RANK_DEPTH_PAGES", "3"))
if RANK_DEPTH_PAGES not in (1, 2, 3, 5, 10):
    RANK_DEPTH_PAGES = 3
RANK_MAX_CHECKS = int(os.environ.get("DFVE_RANK_MAX_CHECKS", "120"))
RANK_PACE_SECONDS = float(os.environ.get("DFVE_RANK_PACE_SECONDS", "8"))
RANK_BATCH_SIZE = max(1, int(os.environ.get("DFVE_RANK_BATCH_SIZE", "10")))
RANK_BATCH_PAUSE_SECONDS = float(os.environ.get("DFVE_RANK_BATCH_PAUSE_SECONDS", "60"))
RANK_TIMEOUT_SECONDS = float(os.environ.get("DFVE_RANK_TIMEOUT_SECONDS", "40"))

# 6.6 Copilot monthly runs and 6.7 monthly UI spot checks through the VPS browser
# collector (scripts/dfve-ui-collect.mjs, the GEO worker's collector). Off unless a
# collector (command or URL) AND DFVE_UI_ENGINES are set.
UI_COLLECTOR_CMD = os.environ.get("DFVE_UI_COLLECTOR_CMD", "").strip()
UI_COLLECTOR_URL = os.environ.get("DFVE_UI_COLLECTOR_URL", "").strip()
UI_COLLECTOR_SECRET = os.environ.get("DFVE_UI_COLLECTOR_SECRET", "").strip()
UI_COLLECTOR_CWD = os.environ.get("DFVE_UI_COLLECTOR_CWD", "").strip()
UI_ENGINES = {e.strip().lower() for e in os.environ.get("DFVE_UI_ENGINES", "").split(",") if e.strip()}
UI_PROMPT_TIMEOUT_SECONDS = int(os.environ.get("DFVE_UI_PROMPT_TIMEOUT_SECONDS", "150"))
UI_SPOT_PROMPTS = max(1, int(os.environ.get("DFVE_UI_SPOT_PROMPTS", "5")))
# Copilot passes per prompt per month (spec decision 2: 1 or 3); 0 prompts cap = whole set.
UI_COPILOT_RUNS = min(3, max(1, int(os.environ.get("DFVE_UI_COPILOT_RUNS", "1"))))
UI_COPILOT_MAX_PROMPTS = max(0, int(os.environ.get("DFVE_UI_COPILOT_MAX_PROMPTS", "0")))
