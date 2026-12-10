import pytest
from dfve import backfill_scores as b


def test_prod_refused_without_confirm():
    with pytest.raises(b.RefusedDatabase):
        b.guard("drfizz")


def test_prod_refused_with_wrong_confirm():
    with pytest.raises(b.RefusedDatabase):
        b.guard("drfizz", confirm_db="drfizz_other")


def test_prod_allowed_with_exact_confirm():
    assert b.guard("drfizz", confirm_db="drfizz") == "drfizz"


def test_paritytest_still_allowed():
    assert b.guard("drfizz_paritytest") == "drfizz_paritytest"
