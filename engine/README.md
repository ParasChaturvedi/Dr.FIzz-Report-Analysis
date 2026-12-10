# DoctorFizz Visibility Engine (Python)

Runs on the VPS. The app only queues work in `ve_jobs`; this worker claims and runs it.

- `analyze` job: crawl the whole site (robots.txt, sitemaps, RSS), pull DataForSEO ranked
  keywords (checked against the website's monthly limit in `ve_cost_caps` / `ve_cost_ledger`),
  run rules v1 (`dfve/rules.py`), write suggested titles/metas with Claude when available, and
  store `ve_crawls`, `ve_crawl_pages`, `ve_findings`, `ve_dfs_snapshots`, `ve_recommendations`.
- The worker queues the first analysis for every newly connected, live site and re-runs it weekly.
- `recheck` job (ENG-16): after an applied fix is confirmed live, only the changed pages are
  re-checked and a provisional score is stored (`ve_delta_checks`, weekly report `provisional`).
- Several workers may run at once (ENG-22): start more `python -m dfve.worker` processes. Jobs are
  claimed atomically (manual and first jobs first), paid-call holds are shared in `ve_budget_holds`,
  and the scheduler runs in one worker at a time (`ve_locks`). Each process needs its own memory.

## Test
    python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
    .venv/bin/python -m pytest -q tests      # uses its own drfizz_paritytest_<pid> database, dropped at the end

## Deploy (VPS)
Code in `/opt/dfve-engine`, env in `/opt/dfve-engine/.env` (mode 600, owner dfve):
`MONGODB_URI`, `MONGODB_DB=drfizz`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`,
`ANTHROPIC_API_KEY`, `DFVE_DATA_DIR=/var/lib/dfve`. Service: `deploy/dfve-engine.service`.
Logs: `journalctl -u dfve-engine -f`.
The ruleset `rules/v1.yaml` ships with the code (thresholds and rec copy; outputs are stamped
`v1+<hash8>` of that file). After a deploy that changes requirements.txt run `.venv/bin/pip install -r requirements.txt`
(pyyaml), and restart the service after any ruleset edit. Rule families live in `dfve/families/<name>.py`.
