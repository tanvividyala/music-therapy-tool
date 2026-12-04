"""Learned mood model (FR-3): shared features, exported coefficients, same numbers as mood.js."""

import copy

import numpy as np
from sklearn.linear_model import Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from tmr.mood_model import (LLM_COLUMNS, SPREAD, choose_model, estimate_mood, export_linear, feature_columns, feature_row,
                            genre_bucket, stretch)

GENRES = ["rock", "indie"]
COLUMNS = feature_columns(GENRES)
QUIET_ACOUSTIC_MINOR = {"energy": 0.15, "valence": 0.2, "acousticness": 0.9, "loudness": -22, "mode": 0}
LOUD_BRIGHT_MAJOR = {"energy": 0.9, "valence": 0.85, "acousticness": 0.05, "loudness": -4, "mode": 1}


def weights(**w):
    return [w.get(c, 0.0) for c in COLUMNS]


# Same toy model as frontend/src/logic/personal.test.js: valence follows audio
# valence plus Claude's lyric valence, arousal follows energy.
TOY = {"kind": "ridge", "columns": COLUMNS, "genres": GENRES,
       "coef": [weights(audio_valence=1, llm_valence=1), weights(audio_energy=1)],
       "intercept": [0.0, 0.0], "raw_mean": [0.0, 0.0], "raw_std": [1.0, 1.0],
       "center": [0.0, 0.0], "spread": SPREAD}


def test_feature_row_has_every_column_and_flags_missing_parts():
    row = feature_row({"energy": 0.5, "genre": "Indie Rock"}, GENRES)
    assert list(row) == COLUMNS
    assert row["has_audio"] == 1 and row["has_lyrics"] == 0 and row["has_llm"] == 0
    assert row["genre_rock"] == 1 and row["genre_indie"] == 0 and row["genre_other"] == 0
    assert "bpm" not in row   # BPM counts once, via calm_score and the BPM filter


def test_half_present_lyric_scores_count_as_missing():
    assert feature_row({"llm_valence": 0.5}, GENRES)["has_llm"] == 0
    assert feature_row({"lyric_valence": 0.5, "lyric_arousal": float("nan")}, GENRES)["has_lyrics"] == 0


def test_genre_buckets():
    assert genre_bucket("", [*GENRES, "unknown"]) == "unknown"
    assert genre_bucket("k-pop", GENRES) == "other"


def test_worked_example_matches_the_browser():
    v, a = estimate_mood(LOUD_BRIGHT_MAJOR, TOY)
    assert abs(v - 0.85 * SPREAD) < 1e-9 and abs(a - 0.9 * SPREAD) < 1e-9
    v2, _ = estimate_mood({**LOUD_BRIGHT_MAJOR, "llm_valence": -0.8, "llm_arousal": 0}, TOY)
    assert abs(v2 - (0.85 - 0.8) * SPREAD) < 1e-9


def test_outputs_stay_in_range_and_follow_inputs():
    for song in (QUIET_ACOUSTIC_MINOR, LOUD_BRIGHT_MAJOR, {"energy": 50, "valence": 50}):
        v, a = estimate_mood(song, TOY)
        assert -1 <= v <= 1 and -1 <= a <= 1
    assert estimate_mood(LOUD_BRIGHT_MAJOR, TOY)[1] > estimate_mood(QUIET_ACOUSTIC_MINOR, TOY)[1]


def test_missing_audio_or_model_returns_none():
    assert estimate_mood({"valence": 0.5}, TOY) == (None, None)
    assert estimate_mood(LOUD_BRIGHT_MAJOR, None) == (None, None)


def test_song_is_unchanged():
    song = copy.deepcopy(LOUD_BRIGHT_MAJOR)
    estimate_mood(song, TOY)
    assert song == LOUD_BRIGHT_MAJOR


def test_exported_coefficients_reproduce_the_fitted_pipeline():
    rng = np.random.default_rng(0)
    songs = [{"energy": rng.random(), "valence": rng.random(), "acousticness": rng.random(),
              "loudness": -20 + 15 * rng.random(), "mode": int(rng.random() > 0.5),
              "genre": ["rock", "indie", "jazz"][i % 3],
              **({"llm_valence": rng.uniform(-1, 1), "llm_arousal": rng.uniform(-1, 1)} if i % 2 else {})}
             for i in range(60)]
    X = np.array([[feature_row(s, GENRES)[c] for c in COLUMNS] for s in songs])
    y = rng.uniform(-1, 1, size=(60, 2))
    pipe = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(X, y)
    fitted = pipe.predict(X)
    model = export_linear(pipe, COLUMNS, GENRES, fitted.mean(0), fitted.std(0), y.mean(0))
    for i, s in enumerate(songs):
        v, a = estimate_mood(s, model)
        for t, got in enumerate((v, a)):
            want = stretch(fitted[i, t], model["raw_mean"][t], model["raw_std"][t], model["center"][t])
            assert abs(got - want) < 1e-9


def test_fallback_model_is_used_when_claude_did_not_score_the_lyrics():
    """Claude out of credits: songs with lyrics but no Claude scores use the
    ridge trained without Claude's inputs; everything else keeps the main one."""
    cols = [c for c in COLUMNS if c not in LLM_COLUMNS]
    fallback = {**TOY, "columns": cols,
                "coef": [[1.0 if c == "lyric_valence" else 0.0 for c in cols], [0.0] * len(cols)]}
    lyrics_only = {**LOUD_BRIGHT_MAJOR, "lyric_valence": -0.6, "lyric_arousal": 0.1}
    with_claude = {**lyrics_only, "llm_valence": -0.8, "llm_arousal": 0.0}
    assert choose_model(lyrics_only, TOY, fallback) is fallback
    assert choose_model(with_claude, TOY, fallback) is TOY
    assert choose_model(LOUD_BRIGHT_MAJOR, TOY, fallback) is TOY   # instrumental
    assert choose_model(lyrics_only, TOY, None) is TOY              # older catalog without a fallback
    v, _ = estimate_mood(lyrics_only, choose_model(lyrics_only, TOY, fallback))
    assert abs(v - (-0.6 * SPREAD)) < 1e-9


# Arousal follows the sound: same checks as frontend/src/logic/mood-algorithm.test.js.
from tmr.mood_model import audio_arousal_export, audio_arousal_raw, blend_arousal  # noqa: E402

SETTINGS = {"share": 0.6, "mean": 0.22, "std": 0.53}


def test_audio_index_ranks_loud_energetic_songs_higher():
    assert audio_arousal_raw(LOUD_BRIGHT_MAJOR) > audio_arousal_raw(QUIET_ACOUSTIC_MINOR)
    assert audio_arousal_raw({"valence": 0.5}) is None


def test_blend_moves_arousal_toward_the_sound_and_is_optional():
    assert blend_arousal(0.1, LOUD_BRIGHT_MAJOR, None) == 0.1
    assert blend_arousal(-0.5, LOUD_BRIGHT_MAJOR, SETTINGS) > -0.5
    assert blend_arousal(0.5, QUIET_ACOUSTIC_MINOR, SETTINGS) < 0.5


def test_estimate_mood_applies_exported_blend_to_arousal_only():
    v0, a0 = estimate_mood(LOUD_BRIGHT_MAJOR, TOY)
    v1, a1 = estimate_mood(LOUD_BRIGHT_MAJOR, {**TOY, "audio_arousal": SETTINGS})
    assert v1 == v0 and a1 != a0 and -1 <= a1 <= 1


def test_export_centers_at_zero_and_carries_blend_settings():
    settings = audio_arousal_export([0.1, 0.3, 0.5])
    assert settings["share"] == 0.6 and abs(settings["mean"] - 0.3) < 1e-9 and settings["std"] > 0
