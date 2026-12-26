import json
import shutil
from pathlib import Path

import pytest
from mye_kit import rubrics

REPO = Path(__file__).resolve().parents[3]
KEYS = {"market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics",
        "founder"}


def test_repo_rubrics_load_and_render():
    loaded = rubrics.load_all()
    assert set(loaded) == KEYS
    text = rubrics.render("market")
    assert "Measures:" in text and "1-2 Negligible:" in text and "9-10 Category-defining:" in text
    assert "for `wouldChange` only" in text
    assert text.index("1-2 ") < text.index("3-4 ") < text.index("9-10 ")


def test_get_unknown_key():
    with pytest.raises(rubrics.RubricError, match="no rubric for dimension 'nope'"):
        rubrics.get("nope")


def _copy(tmp_path, monkeypatch):
    dst = tmp_path / "rubrics"
    shutil.copytree(REPO / "packages" / "contracts" / "rubrics", dst)
    monkeypatch.setenv("MYE_RUBRICS_DIR", str(dst))
    return dst


def test_override_dir_and_validation(tmp_path, monkeypatch):
    dst = _copy(tmp_path, monkeypatch)
    assert set(rubrics.load_all()) == KEYS
    doc = json.loads((dst / "market.json").read_text())
    doc["bands"] = doc["bands"][:4]
    (dst / "market.json").write_text(json.dumps(doc))
    # cached per directory: a new directory is needed to see edits
    dst2 = tmp_path / "r2"
    shutil.copytree(dst, dst2)
    monkeypatch.setenv("MYE_RUBRICS_DIR", str(dst2))
    with pytest.raises(rubrics.RubricError, match=r"market\.json"):
        rubrics.load_all()


def test_key_must_match_file_name(tmp_path, monkeypatch):
    dst = _copy(tmp_path, monkeypatch)
    doc = json.loads((dst / "gtm.json").read_text())
    doc["key"] = "other"
    (dst / "gtm.json").write_text(json.dumps(doc))
    monkeypatch.setenv("MYE_RUBRICS_DIR", str(tmp_path / "rubrics/."))
    with pytest.raises(rubrics.RubricError, match="must match the file name"):
        rubrics.load_all()


def test_band_order_is_enforced(tmp_path, monkeypatch):
    dst = _copy(tmp_path, monkeypatch)
    doc = json.loads((dst / "gtm.json").read_text())
    doc["bands"][0], doc["bands"][1] = doc["bands"][1], doc["bands"][0]
    (dst / "gtm.json").write_text(json.dumps(doc))
    monkeypatch.setenv("MYE_RUBRICS_DIR", str(tmp_path / "rubrics/./"))
    with pytest.raises(rubrics.RubricError, match="in order"):
        rubrics.load_all()
