"""Learned mood model (est_valence, est_arousal) for any song. Covers part of FR-3.

A ridge regression trained in notebooks/01_build_catalog.ipynb to predict
MuSe valence/arousal from inputs that exist for any song with a Spotify ID:

  - ReccoBeats audio features (energy, valence, danceability, acousticness,
    instrumentalness, loudness, speechiness, mode)
  - lyric scores when the song has lyrics: the emotion classifier's 7
    probabilities and its (V, A) point (tmr.lyrics), plus Claude's reading of
    the lyrics (tmr.llm_lyrics)
  - genre, as a one-hot over the catalog's most common genres

BPM is NOT an input: the spec says BPM must count once, and it already counts
through calm_score() and the per-goal BPM filter.

Ridge is linear, so the fitted model is exported as plain coefficients
(export_linear) and runs the same way here and in the browser
(frontend/src/logic/mood.js). Keep the two in sync.

Arousal is anchored in the sound. MuSe arousal comes from Last.fm tags, so the
ridge learns as much from genre (soundtrack and jazz "high", folk and hip-hop
"low") as from energy, and it is the weakest of the two predictions (held-out
R2 about 0.09). For a calming tool the arousal that matters is how intense the
music is to hear, so the final arousal blends the ridge with an audio-only
intensity index (energy, loudness, acousticness; see audio_arousal). The blend
weight and the index's catalog mean and std are exported with the model
(meta.mood_model.audio_arousal) so the browser applies the same blend. BPM is
still not used, so it counts once (calm_score and the BPM filter).

Both outputs are centered at 0, the middle of the user's mood grid. MuSe's mean
arousal is about -0.18 because Warriner word ratings run low on arousal, not
because the average song is calm, so centering on MuSe's mean put an ordinary
song below the middle of the grid the user taps.

Two ridge models ship (catalog.json meta): the main one with Claude's inputs,
and a fallback trained without them (columns minus LLM_COLUMNS). Every
training song with lyrics also had Claude scores, so the main model has never
seen lyrics without them. When Claude is unavailable (no API key, out of
credits, API down), choose_model() picks the fallback for those songs.
"""

from tmr.lyrics import EMOTIONS

AUDIO_FEATURES = ["energy", "valence", "danceability", "acousticness",
                  "instrumentalness", "loudness", "speechiness", "mode"]

# Predictions are stretched to this standard deviation around MuSe's mean.
# The model's raw output sits near the middle of the grid (MuSe labels do), so
# without the stretch no song would reach route endpoints like Sleep's arousal
# of -0.8. A linear stretch keeps the model's ordering. 0.45 is about the
# spread the earlier estimates had (0.39-0.49): a design choice.
SPREAD = 0.45

LLM_COLUMNS = ["has_llm", "llm_valence", "llm_arousal"]

# Audio intensity index (audio_arousal): weights on each feature after mapping
# it to -1..+1. Energy leads; loudness and a lack of acoustic instruments add.
AUDIO_AROUSAL_WEIGHTS = {"energy": 0.5, "loudness": 0.3, "acousticness": -0.2}
# Share of the final arousal that comes from the audio index; the rest is the
# ridge. On the catalog, 0.6 costs 0.02 of Spearman against MuSe arousal
# (0.31 -> 0.29) while making arousal follow how the music sounds.
AUDIO_AROUSAL_SHARE = 0.6
# Typical values used when a feature is missing (catalog means).
AUDIO_DEFAULTS = {"energy": 0.575, "loudness": -10.15, "acousticness": 0.338}


def _clamp(x, lo=-1.0, hi=1.0):
    return max(lo, min(hi, x))


def loudness_unit(db):
    """-21.5 dB -> -1, -3.5 dB -> +1 (5th-95th percentile of ReccoBeats loudness)."""
    return _clamp((float(db) + 12.5) / 9)


def audio_arousal_raw(song):
    """Unscaled audio intensity of a song from its ReccoBeats features, or None
    without energy. Missing loudness/acousticness use catalog means."""
    if _num(song.get("energy")) is None:
        return None
    get = lambda k: _num(song.get(k)) if _num(song.get(k)) is not None else AUDIO_DEFAULTS[k]
    w = AUDIO_AROUSAL_WEIGHTS
    return (w["energy"] * (2 * get("energy") - 1)
            + w["loudness"] * loudness_unit(get("loudness"))
            + w["acousticness"] * (2 * get("acousticness") - 1))


def audio_arousal_export(raw_values, share=AUDIO_AROUSAL_SHARE):
    """The blend settings to ship with the model: the share and the audio
    index's mean and std over the training songs."""
    vals = [v for v in raw_values if v is not None]
    mean = sum(vals) / len(vals)
    std = (sum((v - mean) ** 2 for v in vals) / len(vals)) ** 0.5
    return {"share": share, "weights": dict(AUDIO_AROUSAL_WEIGHTS), "mean": mean, "std": std or 1.0}


def blend_arousal(learned, song, settings, spread=SPREAD):
    """Final arousal: settings["share"] of the audio index (scaled to the same
    spread as the ridge, centered at 0) plus the rest from the ridge's arousal.
    With no settings or no audio, the ridge's arousal is returned unchanged."""
    raw = audio_arousal_raw(song)
    if not settings or raw is None or learned is None:
        return learned
    audio = _clamp((raw - settings["mean"]) / (settings["std"] or 1.0) * spread)
    share = settings["share"]
    return _clamp(share * audio + (1 - share) * learned)


def _num(x):
    """Float, or None for missing/NaN."""
    if x is None:
        return None
    x = float(x)
    return None if x != x else x


def genre_bucket(genre, genres):
    """The first of `genres` (most common first) that the song's genre contains,
    else "other". Catalog songs carry a MuSe genre ("rock"); Spotify songs carry
    an artist genre ("indie rock"), which lands in the same bucket."""
    g = str(genre or "").lower().strip() or "unknown"   # the notebook fills missing genres the same way
    return next((name for name in genres if name in g), "other")


def feature_columns(genres):
    return ["has_audio", *[f"audio_{f}" for f in AUDIO_FEATURES],
            "has_lyrics", "lyric_valence", "lyric_arousal", *[f"emo_{e}" for e in EMOTIONS],
            "has_llm", "llm_valence", "llm_arousal",
            *[f"genre_{g}" for g in [*genres, "other"]]]


def feature_row(song, genres):
    """Model inputs for one song. song is a dict with the audio feature names
    (energy, valence, ... as 0..1 / dB / 0-1 mode), and optionally
    lyric_valence, lyric_arousal, emotions ({emotion: prob}) or emo_<emotion>,
    llm_valence, llm_arousal and genre. Missing parts become 0 plus a has_* flag.
    """
    row = {}
    audio = {f: _num(song.get(f)) for f in AUDIO_FEATURES}
    row["has_audio"] = int(audio["energy"] is not None)
    for f in AUDIO_FEATURES:
        row[f"audio_{f}"] = audio[f] if audio[f] is not None else 0.0

    lv, la = _num(song.get("lyric_valence")), _num(song.get("lyric_arousal"))
    has_lyrics = lv is not None and la is not None
    row["has_lyrics"] = int(has_lyrics)
    row["lyric_valence"] = lv if has_lyrics else 0.0
    row["lyric_arousal"] = la if has_lyrics else 0.0
    emotions = song.get("emotions") or {}
    for e in EMOTIONS:
        p = _num(emotions.get(e, song.get(f"emo_{e}")))
        row[f"emo_{e}"] = p if (has_lyrics and p is not None) else 0.0

    yv, ya = _num(song.get("llm_valence")), _num(song.get("llm_arousal"))
    has_llm = yv is not None and ya is not None
    row["has_llm"] = int(has_llm)
    row["llm_valence"] = yv if has_llm else 0.0
    row["llm_arousal"] = ya if has_llm else 0.0

    bucket = genre_bucket(song.get("genre"), genres)
    for g in [*genres, "other"]:
        row[f"genre_{g}"] = int(bucket == g)
    return row


def export_linear(pipeline, columns, genres, raw_mean, raw_std, center=(0.0, 0.0), audio_arousal=None):
    """Turn a fitted StandardScaler + Ridge pipeline into plain JSON numbers.
    The scaler is folded into the weights, so predict() needs no scaler:
        raw = intercept + sum(coef * x)
    raw_mean / raw_std / center (per target: valence, arousal) set the stretch.
    center defaults to (0, 0), the middle of the user's mood grid.
    audio_arousal: audio_arousal_export() settings, applied by estimate_mood.
    """
    scaler, ridge = pipeline[0], pipeline[-1]
    scale = [s if s else 1.0 for s in scaler.scale_]
    coef = [[float(c / s) for c, s in zip(row, scale)] for row in ridge.coef_]
    intercept = [float(b - sum(c * m for c, m in zip(row, scaler.mean_)))
                 for b, row in zip(ridge.intercept_, coef)]
    return {"kind": "ridge", "columns": list(columns), "genres": list(genres),
            "coef": coef, "intercept": intercept,
            "raw_mean": [float(x) for x in raw_mean], "raw_std": [float(x) or 1.0 for x in raw_std],
            "center": [float(x) for x in center], "spread": SPREAD,
            **({"audio_arousal": audio_arousal} if audio_arousal else {})}


def stretch(raw, mean, std, center, spread=SPREAD):
    return max(-1.0, min(1.0, center + (raw - mean) / (std or 1.0) * spread))


def has_llm_scores(song):
    return _num(song.get("llm_valence")) is not None and _num(song.get("llm_arousal")) is not None


def has_lyric_scores(song):
    return _num(song.get("lyric_valence")) is not None and _num(song.get("lyric_arousal")) is not None


def choose_model(song, model, fallback=None):
    """The model to score this song with: the Claude-free fallback when the song
    has lyric scores but no Claude scores (and a fallback exists), else model.
    Instrumentals keep the main model: it was trained on them without Claude."""
    if fallback is not None and has_lyric_scores(song) and not has_llm_scores(song):
        return fallback
    return model


def estimate_mood(song, model):
    """Return (est_valence, est_arousal), each in [-1, 1], from an export_linear()
    dict. Returns (None, None) if the song has no audio features. Read-only."""
    if model is None or _num(song.get("energy")) is None:
        return None, None
    row = feature_row(song, model["genres"])
    x = [row[c] for c in model["columns"]]
    out = []
    for t in range(2):
        raw = model["intercept"][t] + sum(c * v for c, v in zip(model["coef"][t], x))
        out.append(stretch(raw, model["raw_mean"][t], model["raw_std"][t], model["center"][t], model["spread"]))
    return out[0], blend_arousal(out[1], song, model.get("audio_arousal"), model["spread"])
