import pytest
from mye_agents.llm.config import ModelPrice, Secret, from_env, load_routing, prices

R = load_routing()


def test_routing_loads_and_prices():
    assert R["order"] == ["anthropic", "openai", "proxy"]
    assert prices(R)["claude-sonnet-5-5"] == ModelPrice(3.0, 15.0)


def test_anthropic_defaults_and_base_override():
    (c,) = from_env({"ANTHROPIC_API_KEY": "sk-test-0000000000"}, R)
    assert c.id == "anthropic" and c.protocol == "anthropic"
    assert c.base_url == "https://api.anthropic.com"
    assert c.model_for("deep") == "claude-opus-5-5"
    (c,) = from_env({"ANTHROPIC_API_KEY": "sk-test-0000000000", "ANTHROPIC_BASE_URL": "http://gw:8080/"}, R)
    assert c.base_url == "http://gw:8080"


def test_openai_default_and_custom_base():
    (c,) = from_env({"OPENAI_API_KEY": "sk-test-0000000000"}, R)
    assert c.max_tokens_param == "max_completion_tokens" and c.base_url == "https://api.openai.com/v1"
    (c,) = from_env({"OPENAI_API_KEY": "sk-test-0000000000", "OPENAI_BASE_URL": "http://llm.local/v1/"}, R)
    assert c.max_tokens_param == "max_tokens" and c.base_url == "http://llm.local/v1"
    (c,) = from_env({"OPENAI_API_KEY": "sk-test-0000000000", "OPENAI_BASE_URL": "http://l/v1",
                     "OPENAI_MAX_TOKENS_PARAM": "max_completion_tokens"}, R)
    assert c.max_tokens_param == "max_completion_tokens"


def test_proxy_single_and_per_tier_models():
    env = {"MYE_LLM_BASE_URL": "http://localhost:11434/v1/", "MYE_LLM_API_KEY": "sk-test-0000000000",
           "MYE_LLM_MODEL": "llama3", "MYE_LLM_TOOL_MODE": "json", "MYE_LLM_PROTOCOL": "openai"}
    (c,) = from_env(env, R)
    assert c.id == "proxy" and c.base_url == "http://localhost:11434/v1" and c.tool_mode == "json"
    assert all(c.model_for(t) == "llama3" for t in ("fast", "standard", "deep"))
    env2 = {"MYE_LLM_BASE_URL": "http://p", "MYE_LLM_PROTOCOL": "anthropic",
            "MYE_LLM_MODEL_FAST": "a", "MYE_LLM_MODEL_DEEP": "b", "MYE_LLM_MODEL": "z"}
    (c,) = from_env(env2, R)
    assert c.protocol == "anthropic" and c.api_key is None
    assert (c.model_for("fast"), c.model_for("standard"), c.model_for("deep")) == ("a", "z", "b")


def test_proxy_missing_model_names_variable():
    with pytest.raises(ValueError, match="MYE_LLM_MODEL"):
        from_env({"MYE_LLM_BASE_URL": "http://p", "MYE_LLM_API_KEY": "sk-test-0000000000"}, R)


def test_order_follows_routing_and_empty_env():
    env = {"MYE_LLM_BASE_URL": "http://p", "MYE_LLM_MODEL": "m", "OPENAI_API_KEY": "sk-test-0000000000",
           "ANTHROPIC_API_KEY": "sk-test-1111111111"}
    assert [c.id for c in from_env(env, R)] == ["anthropic", "openai", "proxy"]
    assert [c.id for c in from_env(env, {**R, "order": ["proxy", "openai"]})][:2] == ["proxy", "openai"]
    assert from_env({}, R) == []


def test_secret_masks_key():
    key = "sk-test-0000000000"
    s = Secret(key)
    assert key not in repr(s) and key not in str(s) and key not in f"{s!r}"
    assert s.reveal() == key
    (c,) = from_env({"ANTHROPIC_API_KEY": key}, R)
    assert key not in repr(c)


def test_load_routing_env_override(tmp_path, monkeypatch):
    p = tmp_path / "r.yaml"
    p.write_text("order: [proxy]\n")
    monkeypatch.setenv("MYE_ROUTING", str(p))
    assert load_routing()["order"] == ["proxy"]


def test_secret_registered_for_redaction():
    from mye_kit.redact import redact

    value = "custom-proxy-token-12345"
    Secret(value)
    assert value not in redact(f"failed with {value}")
