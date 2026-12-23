# ruff: noqa: E501
"""Polish coverage of the pre-extraction filter (synthetic, generic sentences; privacy-guard fixtures only)."""

import pytest
from mye_kit.engine import default_engine
from mye_profile.sensitivity import MAX_SENTENCE, classify, filter_text
from profile_helpers import extraction, fact


def dump_db(svc) -> str:
    return "\n".join(str(r) for r in svc.store._c.iterdump())


# (category, spelling with diacritics, diacritic-free spelling)
POLISH = [
    ("family", "Mam żonę i dwoje dzieci.", "Mam zone i dwoje dzieci."),
    ("family", "Mój mąż pracuje za granicą.", "Moj maz pracuje za granica."),
    ("family", "Moja córka chodzi do szkoły.", "Moja corka chodzi do szkoly."),
    ("family", "Rodzice mieszkają w innym mieście.", "Rodzice mieszkaja w innym miescie."),
    ("family", "Mój brat i siostra pomagają.", "Moj brat i siostra pomagaja."),
    ("family", "Jestem po rozwodzie.", "Jestem po rozwodzie."),
    ("faith", "Jestem katolikiem.", "Jestem katolikiem."),
    ("faith", "Jestem muzułmanką.", "Jestem muzulmanka."),
    ("faith", "Chodzę do kościoła co tydzień.", "Chodze do kosciola co tydzien."),
    ("faith", "Moja wiara jest dla mnie ważna.", "Moja wiara jest dla mnie wazna."),
    ("faith", "Jestem ateistą.", "Jestem ateista."),
    ("age", "Mam 34 lata.", "Mam 34 lata."),
    ("age", "Mam trzydzieści pięć lat.", "Mam trzydziesci piec lat."),
    ("age", "Jestem 40-letnim programistą.", "Jestem 40-letnim programista."),
    ("age", "Urodziłem się w małym mieście.", "Urodzilem sie w malym miescie."),
    ("age", "Rocznik 1988.", "Rocznik 1988."),
    ("age", "Jestem w wieku 45 lat.", "Jestem w wieku 45 lat."),
    ("nationality", "Jestem Ukrainką.", "Jestem Ukrainka."),
    ("nationality", "Jestem Polakiem.", "Jestem Polakiem."),
    ("nationality", "Jestem Niemcem z pochodzenia.", "Jestem Niemcem z pochodzenia."),
    ("nationality", "Jestem polskim przedsiębiorcą.", "Jestem polskim przedsiebiorca."),
    ("nationality", "Moja narodowość to sprawa prywatna.", "Moja narodowosc to sprawa prywatna."),
    ("nationality", "Mam obywatelstwo kraju UE.", "Mam obywatelstwo kraju UE."),
    ("health", "Choruję na depresję.", "Choruje na depresje."),
    ("health", "Chodzę na terapię.", "Chodze na terapie."),
    ("health", "Mam nerwicę i bezsenność.", "Mam nerwice i bezsennosc."),
    ("health", "Cierpię na przewlekły ból.", "Cierpie na przewlekly bol."),
    ("health", "Jestem chora od miesiąca.", "Jestem chora od miesiaca."),
    ("body", "Mam 180 cm wzrostu.", "Mam 180 cm wzrostu."),
    ("body", "Ważę 80 kg.", "Waze 80 kg."),
    ("body", "Jestem przystojny.", "Jestem przystojny."),
    ("body", "Chodzę na siłownię.", "Chodze na silownie."),
    ("lifestyle", "Jestem weganinem.", "Jestem weganinem."),
    ("political", "Głosowałem na lewicę.", "Glosowalem na lewice."),
]

KEPT = [
    "Wolę pracę zdalną i asynchroniczną z pisemnymi specyfikacjami.",  # "chronic" inside a longer word
    "Wole prace zdalna i asynchroniczna z pisemnymi specyfikacjami.",
    "Prowadzę sklep internetowy z odzieżą od 5 lat.",
    "Prowadze sklep internetowy z odzieza od 5 lat.",
    "Zbudowałem zespół 12 inżynierów.",
    "Zbudowalem zespol 12 inzynierow.",
    "Sprzedaż wzrosła o 30% w 2023.",
    "Sprzedaz wzrosla o 30% w 2023.",
    "Mamy 200 klientów w Polsce.",
    "Polska firma logistyczna szuka dostawców.",
    "Cyfryzacja to wyzwanie XXI wieku dla branży.",
    "Wzrost przychodów w drugim kwartale.",
    "Przez 8 lat budowałem platformy płatnicze.",
    "Prowadzę kursy programowania dla firm.",
    "Znam rynek e-commerce i logistykę.",
]


@pytest.mark.parametrize("use_engine", [True, False])
@pytest.mark.parametrize(("cat", "with_marks", "plain"), POLISH, ids=[f"{c}-{i}" for i, (c, _, _) in enumerate(POLISH)])
def test_polish_sensitive_sentence_is_dropped(cat, with_marks, plain, use_engine):
    engine = default_engine().call if use_engine else None
    for s in (with_marks, plain):
        r = filter_text(f"Buduję API w Rust. {s} Prowadzę zespół.", engine)
        assert r.kept == ["Buduję API w Rust.", "Prowadzę zespół."], s
        assert sum(r.dropped.values()) == 1, s
    assert classify(with_marks) == classify(plain) is not None


@pytest.mark.parametrize("cat", sorted({c for c, _, _ in POLISH}))
def test_polish_category_is_the_one_counted(cat):
    for c, with_marks, plain in POLISH:
        if c == cat:
            assert classify(with_marks) == cat, with_marks
            assert classify(plain) == cat, plain


@pytest.mark.parametrize("use_engine", [True, False])
@pytest.mark.parametrize("s", KEPT)
def test_polish_business_sentences_are_kept(s, use_engine):
    engine = default_engine().call if use_engine else None
    assert filter_text(s, engine).kept == [s]
    assert classify(s) is None


def test_polish_engine_and_python_agree():
    eng = default_engine().call
    for _, with_marks, plain in POLISH:
        for s in (with_marks, plain):
            assert eng("sensitivity.filter", {"text": s})["kept"] == []


def test_polish_regexes_stay_bounded():
    # long inputs of the repeated fragments must not blow up and the sentence cap still applies
    assert classify(("mam " + "ab " * 300 + "lat")[:MAX_SENTENCE]) is None
    assert classify("x" * (MAX_SENTENCE + 1)) == "oversize"


def test_dropped_polish_text_is_only_counted():
    r = filter_text("Jestem Ukrainką. Mam żonę i dwoje dzieci.", None)
    assert r.kept == [] and r.dropped == {"family": 1, "nationality": 1}
    assert "Ukrain" not in repr(r) and "żon" not in repr(r)


# ---- post-extraction re-check -------------------------------------------------------------

def test_extracted_polish_labels_are_dropped_and_counted(make, caplog):
    svc, _router, client = make(extraction(
        fact("f1", "Python i FastAPI"),
        fact("f2", "Żonaty, dwoje dzieci", "Constraint"),
        fact("f3", "Jestem Ukrainką", "Goal"),
        fact("f4", "Choruje na depresje", "Constraint"),
        fact("f5", "Katolik", "Goal"),
        fact("f6", "Mam 34 lata", "Goal"),
    ))
    r = client.post("/v1/profile/import", json={"text": "Buduję API w Rust i FastAPI."})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [f["text"] for f in body["facts"]] == ["Python i FastAPI"]
    assert body["dropped"] == {"age": 1, "faith": 1, "family": 1, "health": 1, "nationality": 1}
    stored = dump_db(svc) + repr(svc.store.import_log())
    for needle in ("Ukrain", "dwoje", "depresj", "Katolik", "34 lata"):
        assert needle not in stored and needle not in caplog.text
