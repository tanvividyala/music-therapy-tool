"""Claude mood tags scored the MuSe way (FR-3): weighted Warriner average, no title/artist sent."""

import json
from types import SimpleNamespace

from tmr.llm_tags import build_message, lookup, tag_song, tag_vad, top_tags

# Made-up 1-9 ratings in Warriner's format (valence, arousal, dominance).
LEX = {"sad": (2.0, 4.0, 3.0), "calm": (7.0, 1.0, 6.0), "melancholy": (3.0, 4.0, 4.0), "energy": (7.0, 7.0, 6.0)}


class FakeClient:
    def __init__(self, reply, stop_reason="end_turn"):
        self.sent = None
        text = reply if isinstance(reply, str) else json.dumps(reply)

        def create(**kwargs):
            self.sent = kwargs
            return SimpleNamespace(stop_reason=stop_reason, content=[SimpleNamespace(type="text", text=text)])

        self.beta = SimpleNamespace(messages=SimpleNamespace(create=create))


def test_weighted_average_like_muse():
    out = tag_vad([("sad", 100), ("calm", 50)], LEX)
    v = (100 * 2.0 + 50 * 7.0) / 150          # 3.667 on 1-9
    assert abs(out["tag_valence"] - round((v - 5) / 4, 3)) < 1e-9
    assert out["n_tags"] == 2


def test_unknown_tags_are_skipped_and_none_when_nothing_matches():
    assert tag_vad([("sad", 100), ("zzzz", 100)], LEX)["tag_valence"] == round((2.0 - 5) / 4, 3)
    assert tag_vad([("zzzz", 100)], LEX) is None


def test_lookup_finds_base_forms():
    assert lookup("melancholic", LEX)[0] == "melancholy"
    assert lookup("calming", LEX)[0] == "calm"
    assert lookup("two words", LEX) is None


def test_message_has_lyrics_and_audio_but_no_title():
    msg = build_message("some words here", {"bpm": 72.4, "energy": 0.2, "mode": 0, "valence": None})
    assert "<lyrics>\nsome words here\n</lyrics>" in msg
    assert "tempo (BPM): 72" in msg and "energy: 0.2" in msg and "mode: minor" in msg
    assert "valence" not in msg.replace("valence:", "")  # missing value skipped
    assert "instrumental" in build_message(None, {"energy": 0.1})


def test_tag_song_cleans_and_caps():
    client = FakeClient({"tags": [{"tag": " Sad ", "weight": 150}, {"tag": "calm", "weight": 0}]})
    assert tag_song(client, "x", {}) == [("sad", 100)]
    assert client.sent["output_config"]["format"]["type"] == "json_schema"


def test_refusal_gives_none():
    assert tag_song(FakeClient({"tags": []}, stop_reason="refusal"), "x", {}) is None
    assert tag_song(FakeClient("not json"), "x", {}) is None


def test_top_tags_by_weight():
    assert top_tags([("calm", 40), ("sad", 100), ("dreamy", 70), ("dark", 10)]) == ["sad", "dreamy", "calm"]
