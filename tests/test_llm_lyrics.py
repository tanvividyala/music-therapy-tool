"""Claude lyric scores (FR-3): only the lyric goes out, no lyric text comes back (spec section 5)."""

import json
from types import SimpleNamespace

from tmr.llm_lyrics import merge_flags, safe_theme, score_lyrics_llm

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
