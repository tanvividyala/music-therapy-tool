"""Claude lyric scores (FR-3): only the lyric goes out, no lyric text comes back (spec section 5)."""

import json
from types import SimpleNamespace

import pytest

from tmr.llm_lyrics import (ClaudeBreaker, ClaudeUnavailable, is_account_error, merge_flags,
                             safe_theme, score_lyrics_llm)

LYRIC = "the house is quiet since you left and I keep your coat by the door " * 3   # made up


class FakeClient:
    """Stands in for anthropic.Anthropic(); records what was sent."""

    def __init__(self, reply, stop_reason="end_turn"):
        self.sent = None
        reply_text = reply if isinstance(reply, str) else json.dumps(reply)

        def create(**kwargs):
            self.sent = kwargs
            return SimpleNamespace(stop_reason=stop_reason,
                                   content=[SimpleNamespace(type="text", text=reply_text)])

        self.beta = SimpleNamespace(messages=SimpleNamespace(create=create))


SAD = {"valence": -0.7, "arousal": -0.4, "theme": "grief after a partner leaves", "self_harm": False, "substance": False}


def test_scores_are_clamped_and_carry_no_lyric_text():
    client = FakeClient({**SAD, "valence": -3.0})
    out = score_lyrics_llm(client, LYRIC)
    assert out == {"llm_valence": -1.0, "llm_arousal": -0.4,
                   "lyric_theme": "grief after a partner leaves", "llm_flags": ""}
    assert "coat" not in repr(out)


def test_only_the_lyric_is_sent_not_title_or_artist():
    client = FakeClient(SAD)
    score_lyrics_llm(client, LYRIC)
    [msg] = client.sent["messages"]
    assert msg["content"] == f"<lyrics>\n{LYRIC}\n</lyrics>"
    assert client.sent["output_config"]["format"]["type"] == "json_schema"


def test_refusal_or_bad_reply_gives_none():
    assert score_lyrics_llm(FakeClient(SAD, stop_reason="refusal"), LYRIC) is None
    assert score_lyrics_llm(FakeClient("not json"), LYRIC) is None


def test_flags():
    out = score_lyrics_llm(FakeClient({**SAD, "self_harm": True, "substance": True}), LYRIC)
    assert out["llm_flags"] == "self_harm,substance"
    assert merge_flags("substance", "self_harm,substance", "") == "self_harm,substance"


def test_theme_that_quotes_the_lyrics_is_dropped():
    assert safe_theme("keep your coat by the door", LYRIC) == ""
    assert safe_theme("missing someone who left", LYRIC) == "missing someone who left"
    assert len(safe_theme("x" * 200, LYRIC)) <= 60
    long = "wishing to freeze time with a new love while partying and flirting all night"
    assert safe_theme(long, LYRIC) == "wishing to freeze time with a new love while partying and"


class ApiError(Exception):
    """Stands in for anthropic.APIStatusError."""
    def __init__(self, status_code, message=""):
        super().__init__(message)
        self.status_code = status_code


def test_out_of_credits_and_bad_keys_are_account_errors():
    assert is_account_error(ApiError(400, "Your credit balance is too low to access the Anthropic API."))
    assert is_account_error(ApiError(401)) and is_account_error(ApiError(403))
    assert not is_account_error(ApiError(400, "messages: field required"))
    assert not is_account_error(ApiError(500)) and not is_account_error(RuntimeError("timeout"))


def test_breaker_stops_calling_claude_after_running_out_of_credits():
    now = [0.0]
    breaker = ClaudeBreaker(cooldown=900, clock=lambda: now[0], log=lambda msg: None)
    calls = []

    def no_credits():
        calls.append(1)
        raise ApiError(400, "Your credit balance is too low")

    with pytest.raises(ClaudeUnavailable):
        breaker.call(no_credits)
    assert not breaker.available
    with pytest.raises(ClaudeUnavailable):   # fails fast: no second API call
        breaker.call(no_credits)
    assert len(calls) == 1

    now[0] = 901   # after the cooldown it tries Claude again
    assert breaker.available and breaker.call(lambda: "ok") == "ok"


def test_breaker_passes_other_errors_through_and_stays_closed():
    breaker = ClaudeBreaker(log=lambda msg: None)
    with pytest.raises(RuntimeError):
        breaker.call(lambda: (_ for _ in ()).throw(RuntimeError("timeout")))
    assert breaker.available
