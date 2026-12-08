"""Answer-first family (TODO 5.6): do the first 100 words answer the top query."""
from dfve.families import answer_first
from _family_ctx import mkctx, page, run, target

COST_Q = "payroll outsourcing cost"


def _one(lead, q=COST_Q, **kw):
    pages = [page("/", title="Acme", lead=""), page("/payroll/", title="Payroll", lead=lead)]
    return run(answer_first, "answer_first", mkctx(pages, targets=[target(q, "/payroll/", **kw)]))


def test_opening_without_the_query_words():
    res = _one("In today's fast-paced world, businesses need to elevate their back office.\nWe are here to help.")
    f = res["findings"][0]
    assert f["rule_id"] == "answer_first.terms_missing" and f["query"] == COST_Q
    m = f["evidence"]["metrics"]
    assert m["head_terms"] == ["cost", "outsourc", "payroll"] and m["terms_found"] == [] and m["verdict"] == "terms_missing"
    assert "in today's" in m["filler"] and "fast-paced" in m["filler"]
    assert "0 of the 3 main words" in f["problem"]


def test_cost_query_needs_a_number():
    res = _one("Payroll outsourcing is a smart choice for growing teams. Outsourcing your payroll saves time and stress.")
    f = res["findings"][0]
    assert f["rule_id"] == "answer_first.no_direct_answer"
    assert f["evidence"]["metrics"]["needs_number"] is True and "gives a number." in f["problem"]


def test_number_or_direct_statement_passes():
    assert _one("Payroll outsourcing costs £5 to £15 per employee per month in the UK. Here is what changes the price.")["findings"] == []
    assert _one("Payroll outsourcing is when an outside firm runs your payroll for you.", q="what is payroll outsourcing")["findings"] == []


def test_only_the_first_100_words_count():
    lead = ("Payroll outsourcing matters. " + "word " * 120) + "\nPayroll outsourcing costs £10 per payslip."
    f = _one(lead)["findings"][0]
    assert f["rule_id"] == "answer_first.no_direct_answer" and f["evidence"]["metrics"]["word_count"] == 100


def test_prompt_target_uses_source_query_and_prompt_id():
    pages = [page("/", title="Acme", lead=""), page("/payroll/", title="Payroll", lead="Welcome to Acme.")]
    t = target("P07", "/payroll/", kind="prompt", text="who handles payroll outsourcing for uk firms?", source_query="payroll outsourcing")
    f = run(answer_first, "answer_first", mkctx(pages, targets=[t]))["findings"][0]
    assert (f["rule_id"], f["query"], f["prompt_id"]) == ("answer_first.terms_missing", "payroll outsourcing", "P07")


def test_missing_text_never_resolves():
    pages = [page("/", title="Acme"), page("/payroll/", title="Payroll")]
    res = run(answer_first, "answer_first", mkctx(pages, targets=[target(COST_Q, "/payroll/")]))
    assert res["status"]["answer_first"]["status"] == "skipped"
    pages = [page("/", title="Acme", lead="x"), page("/payroll/", title="Payroll"), page("/tax/", title="Tax", lead="Tax returns cost £100.")]
    res = run(answer_first, "answer_first", mkctx(pages, targets=[target(COST_Q, "/payroll/"), target("tax return cost", "/tax/")]))
    assert res["findings"] == [] and res["checked"] == {"answer_first": set()}, "an unreadable live page blocks resolution"
