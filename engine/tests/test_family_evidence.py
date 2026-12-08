"""Evidence family (TODO 5.7): a named source or first-party proof near each claim."""
from dfve.families import evidence
from _family_ctx import mkctx, page, run, target

CASE = "https://acme.test/case-studies/northwind/"


def P(text, links=()):
    return {"tag": "p", "text": text, "links": list(links)}


def _run(paras, *, path="/blog/payroll-guide/", profile=None, targets=(), links=()):
    pages = [page("/", title="Acme", paras=[]), page(path, title="Guide", paras=paras, links=links)]
    return run(evidence, "evidence", mkctx(pages, profile=profile, targets=targets))


def test_unsourced_claims_are_flagged_with_examples():
    res = _run([P("We are the leading payroll bureau in the UK and 95% of clients renew every year."),
                P("Studies show that outsourcing saves 3 out of 4 firms money.")])
    f = res["findings"][0]
    assert f["rule_id"] == "evidence.unsourced_claims" and f["priority"] == 3 and f["family"] == "Content"
    m = f["evidence"]["metrics"]
    assert m["unsourced_claims"] == 4 and m["claims"] == 4
    assert sorted(m["claim_kinds"]) == ["research", "statistic", "superlative"]
    assert {e["match"] for e in m["examples"]} >= {"95%", "leading", "Studies show", "3 out of 4"}
    assert "Do not change a number" in f["fix"]


def test_sources_in_the_same_paragraph_count():
    sourced = [P("Employer NI starts at £5,000, and 40% of firms got it wrong.", [{"url": "https://www.gov.uk/ni", "internal": False, "text": "GOV.UK"}]),
               P("According to HMRC, 12% of payroll submissions are late."),
               P("A survey by Xero found 60% of owners do payroll at night."),
               P("Our analysis of 1,200 payrolls shows errors fall 30%."),
               P("Clients save 20% (ONS, 2025)."),
               P("Get 20% off this month. Founded in 2012."),
               P("We follow best practice for every client.")]
    res = _run(sourced)
    assert res["findings"] == [] and res["checked"] == {"evidence": {"evidence.unsourced_claims"}}


def test_case_study_link_rule_on_money_and_target_pages():
    prof = {"case_studies": [CASE]}
    res = _run([P("Plain words.")], path="/services/payroll/", profile=prof)
    f = res["findings"][0]
    assert f["rule_id"] == "evidence.case_study_not_linked" and f["evidence"]["metrics"]["case_study_count"] == 1 and CASE in f["fix"]
    assert run(evidence, "evidence", mkctx([page("/services/payroll/", title="Payroll", paras=[], links=["/case-studies/northwind/"])],
                                           profile=prof))["findings"] == []
    t = [target("payroll guide", "/blog/payroll-guide/")]
    assert [f["rule_id"] for f in _run([P("Plain.")], profile=prof, targets=t)["findings"]] == ["evidence.case_study_not_linked"]
    assert _run([P("Plain.")], profile=prof)["findings"] == [], "a plain blog post that is not a target is not asked to link a case study"
    res = _run([P("We are the leading bureau.")], path="/services/payroll/", profile=prof)
    assert {f["rule_id"]: f["priority"] for f in res["findings"]} == {"evidence.unsourced_claims": 2, "evidence.case_study_not_linked": 2}


def test_case_study_link_counts_as_proof_and_missing_text_skips():
    link = [{"url": CASE, "internal": True, "text": "Northwind"}]
    assert _run([P("We cut payroll errors by 80%.", link)], profile={"case_studies": [CASE]})["findings"] == []
    res = run(evidence, "evidence", mkctx([page("/", title="Acme")]))
    assert res["status"]["evidence"]["status"] == "skipped"
