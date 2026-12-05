"""Input data checks (spec section 5): types, ranges, missing values, joins.

Also checks the shipped app catalog (frontend/public/catalog.json), the data
the deployed app actually builds playlists from.
"""

import json
import math
from pathlib import Path

import pytest

from tmr.validate import (DataError, check_join, validate_answers, validate_app_catalog, validate_muse,
                          validate_songs)

ROOT = Path(__file__).resolve().parents[1]
APP_CATALOG = ROOT / "frontend" / "public" / "catalog.json"
SID = "5RBQdZUyqi91YxY8OIDWad"


def song(**over):
    row = {
        "song_id": 1, "spotify_id": SID, "title": "We", "genre": "indie", "artist": "Stakka Bo",
        "muse_dominance": 0.1, "muse_valence": -0.2, "muse_arousal": 0.3,
        "bpm": 103.0, "bpm_source": "reccobeats",
        "lyric_valence": -0.1, "lyric_arousal": 0.2, "flags": "",
        "est_valence": -0.3, "est_arousal": 0.4, "calm_score": -0.2,
    }
    row.update(over)
    return row


def errors_of(fn, *args):
    with pytest.raises(DataError) as e:
        fn(*args)
    return "\n".join(e.value.errors)


# ---------- songs table (catalog.db) ----------

def test_valid_songs_pass():
    instrumental = song(song_id=2, spotify_id="0" * 22, lyric_valence=None, lyric_arousal=None)
    assert validate_songs([song(), instrumental]) == 2


def test_songs_nan_counts_as_missing_in_required_columns():
    assert "est_valence is missing" in errors_of(validate_songs, [song(est_valence=float("nan"))])


@pytest.mark.parametrize("col,value,message", [
    ("bpm", 300.0, "outside [40, 220]"),               # range
    ("bpm", 39.9, "outside [40, 220]"),
    ("bpm", "120", "must be a number"),                # type
    ("bpm", True, "must be a number"),                 # bool is not a tempo
    ("muse_valence", 1.01, "outside [-1.0, 1.0]"),
    ("calm_score", -1.5, "outside"),
    ("song_id", 1.5, "must be an integer"),
    ("spotify_id", "not-an-id", "22-character Spotify ID"),
    ("title", "   ", "non-empty text"),
    ("bpm_source", "lastfm", "not one of"),
    ("flags", "self harm", "malformed flags"),
    ("flags", None, "flags is missing"),               # "" when none, never NULL
])
def test_songs_reject_bad_values(col, value, message):
    assert message in errors_of(validate_songs, [song(**{col: value})])


def test_songs_boundaries_are_inclusive():
    assert validate_songs([song(bpm=40.0, muse_valence=-1.0, est_arousal=1.0)]) == 1
    assert validate_songs([song(bpm=220.0, calm_score=1.0)]) == 1


def test_songs_reject_duplicate_ids_and_missing_columns():
    assert "duplicate spotify_id" in errors_of(validate_songs, [song(), song(song_id=2)])
    assert "duplicate song_id" in errors_of(validate_songs, [song(), song(spotify_id="0" * 22)])
    row = song()
    del row["calm_score"]
    assert "missing columns ['calm_score']" in errors_of(validate_songs, [row])
    assert "no rows" in errors_of(validate_songs, [])


def test_songs_lyric_scores_are_both_set_or_both_null():
    assert "both be set or both be NULL" in errors_of(validate_songs, [song(lyric_arousal=None)])


def test_songs_reject_lyric_text():
    # Spec section 5: never store lyric text.
    assert "lyric text" in errors_of(validate_songs, [song(title="la " * 200)])


def test_errors_list_every_problem_not_just_the_first():
    e = pytest.raises(DataError, validate_songs, [song(bpm=999.0, muse_arousal=5.0)]).value
    assert len(e.errors) == 2


def test_muse_checks():
    muse = [{k: song()[k] for k in ("spotify_id", "title", "artist", "genre",
                                    "muse_valence", "muse_arousal", "muse_dominance")}]
    assert validate_muse(muse) == 1
    assert "muse_arousal is missing" in errors_of(validate_muse, [{**muse[0], "muse_arousal": math.nan}])


# ---------- joins ----------

def test_join_counts_matches():
    report = check_join(["a", "b", "c"], ["a", "c", "z"], "songs <- lyric_scores")
    assert report == {"left": 3, "right": 3, "matched": 2, "unmatched": 1}


def test_join_rejects_duplicate_right_keys_that_would_repeat_songs():
    assert "would repeat rows" in errors_of(check_join, ["a", "b"], ["a", "a"], "x")


def test_join_rejects_missing_keys_on_either_side():
    assert "left side has 1 missing" in errors_of(check_join, ["a", None], ["a"], "x")
    assert "right side has 1 missing" in errors_of(check_join, ["a"], ["a", float("nan")], "x")


def test_join_one_to_one_and_required_match():
    assert "left side has duplicate" in errors_of(lambda: check_join(["a", "a"], ["a"], "x", how="one_to_one"))
    assert "no match" in errors_of(lambda: check_join(["a", "b"], ["a"], "x", require_match=True))
    assert check_join([], [], "empty")["matched"] == 0


# ---------- questionnaire answers (FR-2) ----------

@pytest.mark.parametrize("answers,message", [
    ({"stress": 0, "wellbeing": [5, 5]}, "outside 1-10"),
    ({"stress": 11, "wellbeing": [5, 5]}, "outside 1-10"),
    ({"stress": 5, "wellbeing": [5, 12]}, "outside 1-10"),
    ({"stress": "7", "wellbeing": [5, 5]}, "must be an integer"),
    ({"stress": 5.5, "wellbeing": [5, 5]}, "must be an integer"),
    ({"stress": None, "wellbeing": [5, 5]}, "must be an integer"),
    ({"stress": 5, "wellbeing": [5, None]}, "must be an integer"),
    ({"wellbeing": [5, 5]}, "stress is missing"),
    ({"stress": 5, "wellbeing": "5,5"}, "must be a list"),
])
def test_answers_reject_bad_input(answers, message):
    assert message in errors_of(validate_answers, answers)


def test_answers_count_check():
    validate_answers({"stress": 1, "wellbeing": [1, 10]}, n_wellbeing=2)
    assert "expected 2 wellbeing answers" in errors_of(lambda: validate_answers({"stress": 1, "wellbeing": [1]}, n_wellbeing=2))


# ---------- the app catalog the deployed site loads ----------

def test_shipped_app_catalog_is_valid():
    payload = json.loads(APP_CATALOG.read_text())
    assert validate_app_catalog(payload) == len(payload["songs"]) > 0


def test_shipped_app_catalog_covers_every_route_end():
    # FR-3: every goal needs songs near its end mood, or the playlist can't arrive.
    from tmr.config import ROUTES
    songs = json.loads(APP_CATALOG.read_text())["songs"]
    for goal, route in ROUTES.items():
        ev, ea = route["end"]
        near = [s for s in songs if math.hypot(s["mood"][0] - ev, s["mood"][1] - ea) <= 0.35]
        assert len(near) >= 5, f"{goal}: only {len(near)} songs near its end mood"


def test_app_catalog_rejects_bad_payloads():
    payload = json.loads(APP_CATALOG.read_text())
    one = payload["songs"][0]
    assert "n_songs" in errors_of(validate_app_catalog, {"meta": {**payload["meta"], "n_songs": 5}, "songs": [one]})
    bad = {**one, "mood": [0.2]}
    assert "[valence, arousal]" in errors_of(validate_app_catalog, {"meta": {**payload["meta"], "n_songs": 1}, "songs": [bad]})
    zero = {**one, "duration_min": 0}
    assert "duration_min" in errors_of(validate_app_catalog, {"meta": {**payload["meta"], "n_songs": 1}, "songs": [zero]})
    assert "'songs' list" in errors_of(validate_app_catalog, {"meta": {}})
