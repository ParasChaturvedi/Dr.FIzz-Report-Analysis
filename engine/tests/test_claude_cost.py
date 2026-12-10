"""CLAUDE-COST-SERVER-TOOLS: Claude spend counts server tool charges (web search) and the pre-call estimate counts
tool definitions, web search uses and cache writes. Prices checked against the claude-api skill (2026-12-10)."""
from types import SimpleNamespace

import pytest

from dfve import config, paid_cache


def test_prices_for_the_configured_models():
    assert config.COPY_MODEL in paid_cache.CLAUDE_PRICES and config.EXTRACT_MODEL in paid_cache.CLAUDE_PRICES
    opus, haiku = paid_cache.CLAUDE_PRICES["claude-opus-5-5"], paid_cache.CLAUDE_PRICES["claude-haiku-5-5"]
    assert (opus["input"], opus["output"], opus["cache_write"], opus["cache_read"]) == (4.0, 20.0, 5.0, 0.20)
    assert (haiku["input"], haiku["output"], haiku["cache_write"], haiku["cache_read"]) == (0.10, 0.50, 0.125, 0.01)
    assert haiku["long"] == {"over_tokens": 100_000, "input": 0.50, "output": 2.50, "cache_write": 0.625, "cache_read": 0.05}
    assert paid_cache.WEB_SEARCH_USD == 0.01 and paid_cache.SERVER_TOOL_USD["web_fetch_requests"] == 0.0
    for m in ("claude-opus-5-5", "claude-haiku-5-5"):
        assert m in paid_cache.CLAUDE_PRICES  # the defaults of COPY_MODEL and EXTRACT_MODEL


@pytest.mark.parametrize("form", ["dict", "attr"])
def test_claude_usd_adds_web_search_and_not_web_fetch(form):
    tokens = {"input_tokens": 10_000, "output_tokens": 1_000, "cache_creation_input_tokens": 2_000, "cache_read_input_tokens": 5_000}
    stu = {"web_search_requests": 4, "web_fetch_requests": 3}
    if form == "dict":
        usage = {**tokens, "server_tool_use": stu}
    else:
        usage = SimpleNamespace(**tokens, server_tool_use=SimpleNamespace(**stu))
    base = (10_000 * 4.0 + 1_000 * 20.0 + 2_000 * 5.0 + 5_000 * 0.20) / 1e6
    assert paid_cache.claude_usd("claude-opus-5-5", usage) == round(base + 4 * 0.01, 6)
    # No server tool use: tokens only.
    plain = dict(tokens) if form == "dict" else SimpleNamespace(**tokens, server_tool_use=None)
    assert paid_cache.claude_usd("claude-opus-5-5", plain) == round(base, 6)


def test_claude_usd_pydantic_like_server_tool_object():
    class STU:  # the SDK's ServerToolUsage: attributes, maybe extra fields
        web_search_requests = 2
        web_fetch_requests = 1
        model_extra = {"code_execution_requests": 5}
    usage = SimpleNamespace(input_tokens=0, output_tokens=0, server_tool_use=STU())
    assert paid_cache.claude_usd("claude-haiku-5-5", usage) == 0.02


def test_haiku_long_prompt_card():
    short = {"input_tokens": 100_000, "output_tokens": 1_000}
    long = {"input_tokens": 100_001, "output_tokens": 1_000}
    assert paid_cache.claude_usd("claude-haiku-5-5", short) == round((100_000 * 0.10 + 1_000 * 0.50) / 1e6, 6)
    assert paid_cache.claude_usd("claude-haiku-5-5", long) == round((100_001 * 0.50 + 1_000 * 2.50) / 1e6, 6)


def test_estimate_counts_tools_web_search_and_cache_writes():
    msgs = [{"role": "user", "content": "x" * 3500}]
    base = paid_cache.claude_estimate("claude-opus-5-5", {"messages": msgs, "max_tokens": 0})
    tools = [{"name": "save", "description": "d" * 700, "input_schema": {"type": "object"}}]
    with_tools = paid_cache.claude_estimate("claude-opus-5-5", {"messages": msgs, "max_tokens": 0, "tools": tools})
    assert with_tools > base
    ws = [{"type": "web_search_20260209", "name": "web_search", "max_uses": 5}]
    with_ws = paid_cache.claude_estimate("claude-opus-5-5", {"messages": msgs, "max_tokens": 0, "tools": ws})
    no_cap = paid_cache.claude_estimate("claude-opus-5-5", {"messages": msgs, "max_tokens": 0,
                                                            "tools": [{"type": "web_search_20260209", "name": "web_search"}]})
    tools_chars = paid_cache._chars(ws)
    assert with_ws == pytest.approx(base + tools_chars / 3.5 * 4.0 / 1e6 + 5 * 0.01, abs=5e-6)
    assert no_cap - with_ws == pytest.approx((paid_cache.WEB_SEARCH_DEFAULT_MAX_USES - 5) * 0.01, abs=1e-4)  # the tool JSON without max_uses is a few characters shorter
    sys_text = "s" * 7000
    plain = paid_cache.claude_estimate("claude-opus-5-5", {"messages": [], "max_tokens": 0, "system": [{"type": "text", "text": sys_text}]})
    cached = paid_cache.claude_estimate("claude-opus-5-5", {"messages": [], "max_tokens": 0,
                                                           "system": [{"type": "text", "text": sys_text, "cache_control": {"type": "ephemeral"}}]})
    # The cached system block is priced at the cache write rate.
    assert plain == round(7000 / 3.5 * 4.0 / 1e6, 6) and cached == round(7000 / 3.5 * 5.0 / 1e6, 6)
    # A plain string system prompt is input; max_tokens is output.
    s = paid_cache.claude_estimate("claude-haiku-5-5", {"messages": [], "system": "abc" * 100, "max_tokens": 1000})
    assert s == round((300 / 3.5 * 0.10 + 1000 * 0.50) / 1e6, 6)


def test_record_claude_writes_server_tool_cost_to_ledger(monkeypatch):
    rec = []
    from dfve import budget
    monkeypatch.setattr(budget, "record", lambda host, sid, usd, ep, job, provider="dataforseo": rec.append((usd, provider)))
    msg = SimpleNamespace(usage={"input_tokens": 0, "output_tokens": 0, "server_tool_use": {"web_search_requests": 3}})
    with paid_cache.claude_context("engine-test-claude-cost", "c.example"):
        paid_cache.record_claude(msg, "claude-opus-5-5", "test")
    assert rec == [(0.03, "anthropic")]
