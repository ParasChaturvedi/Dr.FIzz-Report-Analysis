"""Package F: deterministic query fan-out from observed queries, before Claude's follow-ups."""
import re

from dfve import shortlist
from dfve.db import col


def _head(q, pid="p_h", campaign="Mentions"):
    return {"campaign": campaign, "prompt": f"best {q} options", "prompt_id": pid, "unique_prompt": shortlist.unique_prompt(f"best {q} options"),
            "source_query": q, "target_url": "https://x.test/a", "topic": "t", "fanout": False}


def test_observed_followups_reads_runs_and_gsc_questions():
    col("ve_platform_runs").insert_one({"site_id": "s_fan", "fan_out_queries": ["payroll software for small charities uk"]})
    gsc = {"top_queries": [{"query": "how much does payroll software cost", "impressions": 40}, {"query": "payroll software"}]}
    got = shortlist.observed_followups("s_fan", gsc)
    assert [o["source"] for o in got] == ["ai_fan_out", "search_console"]
    assert got[1]["impressions"] == 40


def test_deterministic_fanout_needs_narrower_superset_and_skips_brand():
    heads = [_head("payroll software")]
    obs = [{"query": "payroll software for charities", "source": "ai_fan_out"},
           {"query": "accounting software for charities", "source": "ai_fan_out"},
           {"query": "acme payroll software review", "source": "ai_fan_out"},
           {"query": "payroll software", "source": "search_console"}]
    out = shortlist.deterministic_fanout(heads, obs, re.compile(r"\bacme\b", re.I), set())
    assert [o["prompt"] for o in out] == ["payroll software for charities"]
    assert out[0]["fanout"] and out[0]["parent_prompt_id"] == "p_h" and out[0]["fanout_source"] == "ai_fan_out"


def test_merge_puts_observed_before_claude_and_caps():
    heads = [_head(f"topic{i} software", pid=f"p{i}") for i in range(shortlist.MAX_PROMPTS - 1)]
    claude_fan = [{**_head("x software", pid="pc"), "fanout": True}]
    det = [{**_head("y software", pid="pd"), "fanout": True, "fanout_source": "search_console"}]
    out = shortlist.merge_fanout(heads + claude_fan, det)
    assert len(out) == shortlist.MAX_PROMPTS and out[-1]["prompt_id"] == "pd"
