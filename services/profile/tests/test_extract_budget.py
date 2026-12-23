"""Profile extraction runs on the fast tier: the tier's output cap must not cut the reply short."""
from __future__ import annotations

from mye_agents.llm.config import load_routing
from mye_profile.extract import MAX_OUTPUT_TOKENS


def test_fast_tier_cap_fits_a_full_extraction_reply():
    # The router lowers any request above the tier cap. A 2048 cap cut Polish profiles mid-JSON.
    cap = int(load_routing()["tiers"]["fast"]["maxTokens"])
    assert cap >= MAX_OUTPUT_TOKENS
