import pytest
from mye_kit.engine import default_engine
from mye_profile.sensitivity import classify, filter_text, sentences
from profile_helpers import SENSITIVE


@pytest.mark.parametrize("cat", sorted(SENSITIVE))
@pytest.mark.parametrize("use_engine", [True, False])
def test_each_category_is_dropped_and_only_counted(cat, use_engine):
    text = f"I build FastAPI services on AWS. {SENSITIVE[cat]} I lead platform teams."
    r = filter_text(text, default_engine().call if use_engine else None)
    assert r.kept == ["I build FastAPI services on AWS.", "I lead platform teams."]
    assert sum(r.dropped.values()) == 1 and list(r.dropped.values()) == [1]
    assert "zq" not in repr(r)


def test_python_port_matches_engine_on_core_categories():
    text = "\n".join(SENSITIVE[c] for c in ("health", "body", "faith", "family")) + "\nI write Rust."
    eng = filter_text(text, default_engine().call)
    port = filter_text(text, None)
    assert eng.kept == port.kept == ["I write Rust."]
    assert eng.dropped == port.dropped


def test_engine_failure_falls_back():
    def boom(op, inp):
        raise RuntimeError("engine_unavailable")
    assert filter_text(SENSITIVE["health"] + " I code.", boom).kept == ["I code."]


@pytest.mark.parametrize("s", [
    "Led a team from 2019-2023 on payments.",
    "Shipped v2.3 of the billing API.",
    "Managed a 40 person engineering budget.",
    "Built a B2B dashboard for hospitals.",
])
def test_professional_sentences_survive(s):
    assert classify(s) is None


def test_split_matches_engine_convention():
    assert sentences("A. B? C\nD") == ["A.", "B?", "C", "D"]
