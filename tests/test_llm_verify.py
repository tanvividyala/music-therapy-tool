"""FR-3 playlist check: one Claude call per playlist, no lyric text or titles out, none back (spec section 5)."""

import json
from types import SimpleNamespace

from tmr import lyrics_api
from tmr.llm_lyrics import ClaudeBreaker
from tmr.llm_verify import MAX_WORDS, build_message, verify_playlist

LYRIC = "the house is quiet since you left and I keep your coat by the door " * 3   # made up
GOAL = {"name": "Calm", "start": "unpleasant, high energy", "end": "Relaxed and content"}


class FakeClient:
    """Stands in for anthropic.Anthropic(); records every call."""

    def __init__(self, reply, stop_reason="end_turn"):
        self.calls = []
        reply_text = reply if isinstance(reply, str) else json.dumps(reply)

        def create(**kwargs):
            self.calls.append(kwargs)
            return SimpleNamespace(stop_reason=stop_reason,
                                   content=[SimpleNamespace(type="text", text=reply_text)])

        self.beta = SimpleNamespace(messages=SimpleNamespace(create=create))


def verdict(i, fits=True, **kw):
    return {"index": i, "tags": ["calm", "Tender", "wistful", "extra"], "theme": "missing someone",
            "self_harm": False, "substance": False, "fits": fits, "reason": "" if fits else "too aggressive", **kw}


SONGS = [
    {"stage": "match", "mood": [-0.4, 0.6], "audio": {"energy": 0.8}, "lyrics": LYRIC},
    {"stage": "shift", "mood": [0.0, 0.1], "audio": {}, "lyrics": None},
    {"stage": "settle", "mood": [0.4, -0.4], "audio": {"bpm": 70}, "lyrics": LYRIC},
]


def test_one_call_for_the_whole_playlist_with_verdicts_in_order():
    client = FakeClient({"songs": [verdict(2, fits=False), verdict(0), verdict(1)]})
    out = verify_playlist(client, GOAL, SONGS)
    assert len(client.calls) == 1
    assert [v["fits"] for v in out] == [True, True, False]
    assert out[0]["mood_tags"] == ["calm", "tender", "wistful"]   # lowercased, at most 3
    assert out[2]["reason"] == "too aggressive"
    assert out[1]["lyric_theme"] == ""                            # no lyrics: no theme


def test_message_has_stage_mood_and_lyrics_but_no_title_or_artist():
    msg = build_message(GOAL, [{**SONGS[0], "title": "Secret Title", "artist": "Secret Artist"}])
    assert "stage: match" in msg and "valence -0.4, arousal 0.6" in msg and "<lyrics>" in msg
    assert "Secret Title" not in msg and "Secret Artist" not in msg


def test_long_lyrics_are_cut_to_keep_the_call_small():
    msg = build_message(GOAL, [{"stage": "match", "lyrics": "word " * (MAX_WORDS * 3)}])
    assert msg.count("word") == MAX_WORDS


def test_self_harm_never_fits_and_themes_cannot_quote_lyrics():
    quoting = "the house is quiet since you left"
    out = verify_playlist(FakeClient({"songs": [verdict(0, self_harm=True, theme=quoting)]}), GOAL, SONGS[:1])
    assert out[0]["fits"] is False and out[0]["flags"] == "self_harm"
    assert out[0]["lyric_theme"] == ""


def test_refusal_or_bad_reply_gives_no_verdicts_and_bad_indices_are_ignored():
    assert verify_playlist(FakeClient({"songs": []}, stop_reason="refusal"), GOAL, SONGS) is None
    assert verify_playlist(FakeClient("not json"), GOAL, SONGS) is None
    out = verify_playlist(FakeClient({"songs": [verdict(7), verdict(0), verdict(0, fits=False)]}), GOAL, SONGS)
    assert out[0]["fits"] is True and out[1] is None and out[2] is None


def test_empty_playlist_makes_no_call():
    client = FakeClient({"songs": []})
    assert verify_playlist(client, GOAL, []) == []
    assert client.calls == []


def test_lyric_memory_expires_and_drops_oldest():
    now = [0.0]
    mem = lyrics_api.LyricMemory(max_items=2, ttl=10, clock=lambda: now[0])
    mem.put("a", "x")
    mem.put("b", "y")
    mem.put("c", "z")
    assert mem.get("a") is None and mem.get("c") == "z"
    now[0] = 11
    assert mem.get("b") is None


def test_service_check_reuses_lyrics_in_memory_and_keys_verdicts_by_spotify_id(monkeypatch):
    client = FakeClient({"songs": [verdict(0), verdict(1, fits=False)]})
    monkeypatch.setattr(lyrics_api, "_client", client)
    monkeypatch.setattr(lyrics_api, "_breaker", ClaudeBreaker(log=lambda *_: None))
    monkeypatch.setattr(lyrics_api, "_lyrics", lyrics_api.LyricMemory())
    monkeypatch.setattr(lyrics_api, "_genius", None)   # any Genius lookup would fail
    lyrics_api._lyrics.put("s1", LYRIC)
    monkeypatch.setitem(lyrics_api._cache, "s2", {"status": "instrumental"})
    tracks = [{"spotify_id": "s1", "title": "T1", "artist": "A", "stage": "match", "mood": [0, 0]},
              {"spotify_id": "s2", "title": "T2", "artist": "B", "stage": "bogus"}]
    out = lyrics_api.check_playlist({"name": "Calm"}, tracks)
    assert out["s1"]["fits"] is True and out["s2"]["fits"] is False
    sent = client.calls[0]["messages"][0]["content"]
    assert "T1" not in sent and "stage: match" in sent and "stage: \n" in sent


def test_service_check_is_skipped_without_claude(monkeypatch):
    monkeypatch.setattr(lyrics_api, "_client", None)
    assert lyrics_api.check_playlist({}, [{"spotify_id": "s1", "title": "T", "artist": "A"}]) == {}
