"""UT-2: Calm score (FR-3)."""

import copy

from tmr.scoring import calm_score

SLOW = {"bpm": 60, "muse_arousal": -0.6, "lyric_valence": 0.3}
FAST = {"bpm": 160, "muse_arousal": 0.7, "lyric_valence": 0.1}
INSTRUMENTAL = {"bpm": 70, "muse_arousal": -0.4, "lyric_valence": None}


def test_ut2_scores_are_within_range():
    for song in (SLOW, FAST, INSTRUMENTAL):
        assert -1.0 <= calm_score(song) <= 1.0


def test_ut2_slow_song_scores_higher_than_fast_song():
    assert calm_score(SLOW) > calm_score(FAST)


def test_ut2_instrumental_scores_without_error():
    # lyric_valence is None; the score must still come from BPM and arousal.
    score = calm_score(INSTRUMENTAL)
    assert isinstance(score, float)


def test_ut2_song_records_are_unchanged():
    songs = [copy.deepcopy(s) for s in (SLOW, FAST, INSTRUMENTAL)]
    originals = copy.deepcopy(songs)
    for song in songs:
        calm_score(song)
    assert songs == originals


def test_calm_score_prefers_claudes_lyric_valence():
    # An upbeat-sounding breakup song: the classifier says happy, Claude says sad.
    base = {"bpm": 80, "est_arousal": 0.0}
    ironic = calm_score({**base, "lyric_valence": 0.6, "llm_valence": -0.6})
    assert ironic < calm_score({**base, "lyric_valence": 0.6})


def test_ut2_tempo_extremes_stay_in_range():
    # Below 50 BPM and above 150 BPM the tempo term is clamped, so the score stays in [-1, 1].
    for bpm in (40, 50, 150, 220):
        for arousal in (-1.0, 1.0):
            for lyric in (-1.0, None, 1.0):
                s = calm_score({"bpm": bpm, "muse_arousal": arousal, "lyric_valence": lyric})
                assert -1.0 <= s <= 1.0
    assert calm_score({"bpm": 40, "muse_arousal": -1.0, "lyric_valence": None}) == 1.0
    assert calm_score({"bpm": 220, "muse_arousal": 1.0, "lyric_valence": None}) == -1.0


def test_ut2_nan_lyric_valence_is_treated_as_instrumental():
    # Pandas rows carry NaN, not None, for missing lyric scores.
    nan_song = {**INSTRUMENTAL, "lyric_valence": float("nan")}
    assert calm_score(nan_song) == calm_score(INSTRUMENTAL)


def test_ut2_missing_or_bad_inputs_raise():
    import pytest
    from tmr.validate import DataError
    for bad in ({"muse_arousal": 0.0}, {"bpm": 0, "muse_arousal": 0.0}, {"bpm": 90},
                {"bpm": 90, "muse_arousal": 1.7}, {"bpm": 90, "est_arousal": float("nan")}):
        with pytest.raises(DataError):
            calm_score(bad)


# ---------- FR-3: genre match and the combined score ----------

from tmr.scoring import genre_match, song_score  # noqa: E402


def test_genre_match_mirrors_the_app():
    assert genre_match({"genre": "indie rock"}, ["rock"]) == 1
    assert genre_match({"genre": "rock"}, ["Indie-Rock"]) == 1
    assert genre_match({"genre": "Hip-Hop"}, ["hip hop"]) == 1
    assert genre_match({"genre": "jazz"}, ["rock"]) == 0
    assert genre_match({"genre": "unknown"}, ["rock"]) == 0
    assert genre_match({"genre": ""}, ["rock"]) == 0
    assert genre_match({"genre": None}, ["rock"]) == 0
    assert genre_match({"genre": "rock"}, []) == 0
    assert genre_match({"genre": "rock"}, None) == 0


def test_song_score_uses_calmness_bpm_and_genre():
    calm_start, calm_goal = (-0.4, 0.6), (0.4, -0.4)   # Calm: energy goes down
    up_start, up_goal = (-0.5, -0.4), (0.6, 0.5)       # Uplift: energy goes up
    # Calming routes prefer the slow song, energising routes the fast one.
    assert song_score(SLOW, calm_start, calm_goal) > song_score(FAST, calm_start, calm_goal)
    assert song_score(FAST, up_start, up_goal) > song_score(SLOW, up_start, up_goal)
    # Genre match adds 0.3, and only for a picked genre.
    rock = {**SLOW, "genre": "rock"}
    import pytest
    assert song_score(rock, calm_start, calm_goal, ["rock"]) - song_score(rock, calm_start, calm_goal) == pytest.approx(0.3)
    assert song_score(rock, calm_start, calm_goal, ["jazz"]) == song_score(rock, calm_start, calm_goal)
