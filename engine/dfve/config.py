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
# Monthly Claude (Anthropic) limit per website, and across all websites together (ENG-07; owner 2026-12-14: keep
# Claude spend small). A ve_cost_caps doc {host, provider: "anthropic", cost_cap_usd} overrides the site limit, host
# "*site*" overrides the per website default, host "*" overrides the global one. The global limit is shared with the
# app (src/lib/cost/claudeCap.js reads and writes the same ve_cost_caps / ve_cost_ledger / ve_budget_holds).
# Must match src/lib/cost/claudeCap.js (CLAUDE_SITE_CAP_DEFAULT_USD, CLAUDE_GLOBAL_CAP_DEFAULT_USD).
DEFAULT_CLAUDE_CAP_USD = float(os.environ.get("DFVE_CLAUDE_CAP_USD", "3"))
CLAUDE_GLOBAL_CAP_USD = float(os.environ.get("DFVE_CLAUDE_GLOBAL_CAP_USD", "8"))

LEASE_SECONDS = 300
HEARTBEAT_SECONDS = 60
MAX_ATTEMPTS = 3
REANALYZE_DAYS = 7

# REF-01: a refresh job (payload.refresh, queued by the app's requestRefresh) re-pulls paid data only when the job
# asks for it (payload.repull, set by the app when Vercel DFVE_REFRESH_REPULL=1) AND this engine switch is on.
# Off by default: a refresh then runs exactly like a weekly analysis and reuses this month's paid data.
REFRESH_REPULL = os.environ.get("DFVE_REFRESH_REPULL", "").strip().lower() in ("1", "true", "yes", "on")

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

# AI answer runs on the VPS browser (owner decision 2026-12-09): engines the report GEO
# worker's local collector can run (Google AI Overviews, Gemini, Claude; ChatGPT and
# Perplexity once a residential proxy is set there) run on every prompt through
# scripts/geo-run-one.mjs; only the rest use DataForSEO. Off when no command is set and
# the default script path does not exist (local development, tests).
# On the VPS the engine service runs as user dfve with ProtectSystem=strict and cannot enter /opt/drfizz
# (root's Chrome profiles, .env.local), so the CLI runs as root behind a socket-activated systemd unit
# (engine/deploy/dfve-geo-run.socket + dfve-geo-run@.service): DFVE_VPS_RUN_SOCKET, default the socket
# path when it exists. DFVE_VPS_RUN_CMD (a command run directly) is for local development.
# os.path.* never raise: Path.is_file() raises PermissionError on Python 3.12 for a path dfve cannot enter.
_VPS_DEFAULT_SOCKET = "/run/dfve-geo-run.sock"
VPS_RUN_SOCKET = os.environ.get("DFVE_VPS_RUN_SOCKET", _VPS_DEFAULT_SOCKET if os.path.exists(_VPS_DEFAULT_SOCKET) else "").strip()
VPS_RUN_CMD = os.environ.get("DFVE_VPS_RUN_CMD", "").strip()
VPS_RUN_CWD = os.environ.get("DFVE_VPS_RUN_CWD", "").strip()
# Claude through the collector is the Anthropic API with web search, billed to the report's Anthropic key
# outside the engine's ledger and caps, so it is NOT free: it runs on the VPS only when switched on here
# (or listed in DFVE_VPS_ENGINES); otherwise Claude stays on DataForSEO inside the monthly limit.
VPS_CLAUDE = os.environ.get("DFVE_VPS_CLAUDE", "").strip().lower() in ("1", "true", "yes", "on")
# Explicit VPS engine list; empty = ask the CLI (it follows the report worker's GEO_WORKER_ENGINES).
VPS_ENGINES = [e.strip().lower() for e in os.environ.get("DFVE_VPS_ENGINES", "").split(",") if e.strip()]
# One prompt after the engine lock is taken: launch 60s + answer 120s + close 24s + start. The CLI stops itself
# (closing its Chrome) at lock wait + this; the caller gives it a further VPS_KILL_GRACE_SECONDS before killing it.
VPS_TIMEOUT_SECONDS = float(os.environ.get("DFVE_VPS_TIMEOUT_SECONDS", "240"))
VPS_KILL_GRACE_SECONDS = float(os.environ.get("DFVE_VPS_KILL_GRACE_SECONDS", "20"))
VPS_CONCURRENCY = max(1, int(os.environ.get("DFVE_VPS_CONCURRENCY", "2")))  # engines at once; one engine is always one prompt at a time
VPS_PACE_SECONDS = float(os.environ.get("DFVE_VPS_PACE_SECONDS", "8"))  # gap between two prompts on the same engine
VPS_LOCK_WAIT_SECONDS = float(os.environ.get("DFVE_VPS_LOCK_WAIT_SECONDS", "30"))  # inside the CLI, per try
VPS_LOCK_RETRIES = max(0, int(os.environ.get("DFVE_VPS_LOCK_RETRIES", "3")))
VPS_LOCK_BACKOFF_SECONDS = float(os.environ.get("DFVE_VPS_LOCK_BACKOFF_SECONDS", "120"))
VPS_BLOCK_STOP = max(1, int(os.environ.get("DFVE_VPS_BLOCK_STOP", "2")))  # blocked answers in a row that stop an engine for the pass
VPS_BLOCK_BACKOFF_SECONDS = float(os.environ.get("DFVE_VPS_BLOCK_BACKOFF_SECONDS", "60"))  # pause after one block before the next prompt
