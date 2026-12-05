"""Input data checks: types, ranges, missing values and joins (spec section 5).

Every table the pipeline builds or the app loads goes through one of these
before it is written:
    validate_muse         MuSe after cleaning (notebook, section 1)
    check_join            each spotify_id join (BPM, lyric scores, Claude, tags)
    validate_songs        the songs table (catalog.db, data/interim/songs.parquet)
    validate_app_catalog  frontend/public/catalog.json, the app's song pool
    validate_answers      questionnaire answers (FR-2), before is_distress

Records are plain dicts (pandas: df.to_dict("records")), so this module needs no
third-party packages. NaN counts as missing. Each check raises DataError listing
every problem it found (up to a limit), not just the first.
"""

import math
import re

SPOTIFY_ID = re.compile(r"[0-9A-Za-z]{22}")
FLAG = re.compile(r"[a-z_]+")
BPM_RANGE = (40, 220)          # same sanity range as the notebook and spotify.js
DURATION_RANGE = (0.1, 120)    # minutes; > 0, and nothing longer than two hours
UNIT = (-1.0, 1.0)             # every mood value is on the -1..+1 grid
MAX_ERRORS = 20


class DataError(ValueError):
    """Input data failed a check. .errors holds every problem found."""

    def __init__(self, where, errors):
        self.errors = list(errors)
        shown = self.errors[:MAX_ERRORS]
        more = len(self.errors) - len(shown)
        tail = f"\n  ... and {more} more" if more > 0 else ""
        super().__init__(f"{where}: {len(self.errors)} problem(s)\n  " + "\n  ".join(shown) + tail)


def is_missing(x):
    return x is None or (isinstance(x, float) and math.isnan(x))


def _is_number(x):
    # bool is an int subclass in Python; True is not a tempo.
    return isinstance(x, (int, float)) and not isinstance(x, bool) and not is_missing(x)


def is_int(x):
    if isinstance(x, bool):
        return False
    if isinstance(x, int):
        return True
    # pandas/numpy ints arrive as numpy types; integer-valued floats are not IDs.
    return type(x).__name__.startswith(("int", "uint"))


# Column rules: (kind, required, extra). kind is "int", "num", "str", "id",
# "flags", "tags" or "mood". extra is a (low, high) range for numbers, or the
# allowed values for strings.
def _check_value(col, value, kind, extra):
    """Return an error message for one value, or None if it is fine."""
    if kind == "int":
        return None if is_int(value) else f"{col} must be an integer, got {value!r}"
    if kind == "num":
        if not _is_number(value):
            return f"{col} must be a number, got {value!r}"
        lo, hi = extra
        return None if lo <= value <= hi else f"{col}={value} is outside [{lo}, {hi}]"
    if kind == "str":
        if not isinstance(value, str) or not value.strip():
            return f"{col} must be non-empty text, got {value!r}"
        return None if extra is None or value in extra else f"{col}={value!r} is not one of {sorted(extra)}"
    if kind == "id":
        ok = isinstance(value, str) and SPOTIFY_ID.fullmatch(value)
        return None if ok else f"{col}={value!r} is not a 22-character Spotify ID"
    if kind == "flags":  # comma-separated theme names, "" when none
        if not isinstance(value, str):
            return f"{col} must be text, got {value!r}"
        bad = [f for f in value.split(",") if f and not FLAG.fullmatch(f)]
        return f"{col} has malformed flags {bad}" if bad else None
    if kind == "tags":
        ok = isinstance(value, list) and all(isinstance(t, str) and t for t in value)
        return None if ok else f"{col} must be a list of words, got {value!r}"
    if kind == "mood":
        ok = (isinstance(value, (list, tuple)) and len(value) == 2
              and all(_is_number(v) and UNIT[0] <= v <= UNIT[1] for v in value))
        return None if ok else f"{col} must be [valence, arousal] in [-1, 1], got {value!r}"
    raise ValueError(f"unknown kind {kind}")


def check_records(records, rules, where, unique=()):
    """Check every record against rules {column: (kind, required, extra)}.

    Missing columns, missing values in required columns, wrong types, values out
    of range and duplicates in the `unique` columns are all errors. Returns the
    number of records checked.
    """
    errors = []
    if not records:
        raise DataError(where, ["no rows"])
    absent = [c for c in rules if c not in records[0]]
    if absent:
        raise DataError(where, [f"missing columns {absent}"])

    seen = {c: {} for c in unique}
    for i, row in enumerate(records):
        label = f"row {i}" + (f" ({row.get('spotify_id')})" if row.get("spotify_id") else "")
        for col, (kind, required, extra) in rules.items():
            value = row.get(col)
            if is_missing(value):
                if required:
                    errors.append(f"{label}: {col} is missing")
                continue
            problem = _check_value(col, value, kind, extra)
            if problem:
                errors.append(f"{label}: {problem}")
        for col in unique:
            value = row.get(col)
            if is_missing(value):
                continue
            if value in seen[col]:
                errors.append(f"{label}: duplicate {col} {value!r} (first at row {seen[col][value]})")
            else:
                seen[col][value] = i
    if errors:
        raise DataError(where, errors)
    return len(records)


def check_join(left_keys, right_keys, where, how="left", require_match=False):
    """Check a join on a key before merging (e.g. songs <- lyric scores on spotify_id).

    Fails when either side has missing keys, the right side has duplicate keys
    (a left join would then repeat songs), the left side has duplicates for a
    one-to-one join, or require_match is set and some left keys find no match.
    Returns {"left", "right", "matched", "unmatched"} counts for the audit log.
    """
    left, right = list(left_keys), list(right_keys)
    errors = []
    for side, keys in (("left", left), ("right", right)):
        n = sum(1 for k in keys if is_missing(k) or k == "")
        if n:
            errors.append(f"{side} side has {n} missing key(s)")

    def dups(keys):
        seen, out = set(), set()
        for k in keys:
            (out if k in seen else seen).add(k)
        return out

    right_dups = dups(right)
    if right_dups:
        errors.append(f"right side has duplicate keys, the join would repeat rows: {sorted(map(str, right_dups))[:5]}")
    if how == "one_to_one":
        left_dups = dups(left)
        if left_dups:
            errors.append(f"left side has duplicate keys: {sorted(map(str, left_dups))[:5]}")
    right_set = set(right)
    matched = sum(1 for k in left if k in right_set)
    unmatched = len(left) - matched
    if require_match and unmatched:
        errors.append(f"{unmatched} left key(s) have no match on the right")
    if errors:
        raise DataError(f"join {where}", errors)
    return {"left": len(left), "right": len(right), "matched": matched, "unmatched": unmatched}


MUSE_RULES = {
    "spotify_id": ("id", True, None),
    "title": ("str", True, None),
    "artist": ("str", True, None),
    "genre": ("str", True, None),
    "muse_valence": ("num", True, UNIT),
    "muse_arousal": ("num", True, UNIT),
    "muse_dominance": ("num", True, UNIT),
}

# The songs table in catalog.db (spec section 5, Schema).
SONGS_RULES = {
    "song_id": ("int", True, None),
    "spotify_id": ("id", True, None),
    "title": ("str", True, None),
    "genre": ("str", True, None),
    "artist": ("str", True, None),
    "muse_dominance": ("num", True, UNIT),
    "muse_valence": ("num", True, UNIT),
    "muse_arousal": ("num", True, UNIT),
    "bpm": ("num", True, BPM_RANGE),
    "bpm_source": ("str", True, {"reccobeats", "getsongbpm"}),
    "lyric_valence": ("num", False, UNIT),   # NULL for instrumentals
    "lyric_arousal": ("num", False, UNIT),
    "flags": ("flags", True, None),
    "est_valence": ("num", True, UNIT),
    "est_arousal": ("num", True, UNIT),
    "calm_score": ("num", True, UNIT),
}

# Each song in frontend/public/catalog.json.
APP_SONG_RULES = {
    "song_id": ("int", True, None),
    "spotify_id": ("id", True, None),
    "title": ("str", True, None),
    "artist": ("str", True, None),
    "genre": ("str", True, None),
    "bpm": ("num", True, BPM_RANGE),
    "duration_min": ("num", True, DURATION_RANGE),
    "lyric_valence": ("num", False, UNIT),
    "llm_valence": ("num", False, UNIT),
    "lyric_theme": ("str", False, None),
    "mood_tags": ("tags", False, None),
    "mood": ("mood", True, None),
}

# Longest text a catalog field may hold. Anything longer could be lyric text,
# which must never be stored (spec section 5, Storage).
MAX_TEXT = 300


def _no_long_text(records, where):
    long = [f"row {i}: {k} is {len(v)} characters (lyric text?)"
            for i, r in enumerate(records) for k, v in r.items()
            if isinstance(v, str) and len(v) >= MAX_TEXT]
    if long:
        raise DataError(where, long)


def validate_muse(records):
    """MuSe after cleaning: one row per Spotify ID, labels on the -1..+1 scale."""
    return check_records(records, MUSE_RULES, "MuSe", unique=("spotify_id",))


def validate_songs(records):
    """The songs table, before it is written to catalog.db."""
    n = check_records(records, SONGS_RULES, "songs", unique=("song_id", "spotify_id"))
    # Instrumentals have neither lyric score; songs with lyrics have both.
    half = [f"row {i}: lyric_valence and lyric_arousal must both be set or both be NULL"
            for i, r in enumerate(records)
            if is_missing(r.get("lyric_valence")) != is_missing(r.get("lyric_arousal"))]
    if half:
        raise DataError("songs", half)
    _no_long_text(records, "songs")
    return n


def validate_app_catalog(payload):
    """frontend/public/catalog.json: {"meta": {...}, "songs": [...]}."""
    if not isinstance(payload, dict) or not isinstance(payload.get("songs"), list):
        raise DataError("catalog.json", ["must be an object with a 'songs' list"])
    meta = payload.get("meta") or {}
    songs = payload["songs"]
    n = check_records(songs, APP_SONG_RULES, "catalog.json songs", unique=("song_id", "spotify_id"))
    errors = []
    if meta.get("n_songs") != n:
        errors.append(f"meta.n_songs is {meta.get('n_songs')!r} but there are {n} songs")
    if not isinstance(meta.get("mood_model"), dict):
        errors.append("meta.mood_model is missing (the app scores listening history with it)")
    if errors:
        raise DataError("catalog.json meta", errors)
    _no_long_text(songs, "catalog.json songs")
    return n


def validate_answers(answers, n_wellbeing=None):
    """Questionnaire answers for is_distress (FR-2): every response an int 1-10.

    A missing or out-of-range answer must not be read as "no distress", so it
    raises instead.
    """
    errors = []
    if not isinstance(answers, dict) or "stress" not in answers:
        raise DataError("answers", ["stress is missing"])
    wellbeing = answers.get("wellbeing", [])
    if not isinstance(wellbeing, (list, tuple)):
        raise DataError("answers", [f"wellbeing must be a list, got {wellbeing!r}"])
    if n_wellbeing is not None and len(wellbeing) != n_wellbeing:
        errors.append(f"expected {n_wellbeing} wellbeing answers, got {len(wellbeing)}")
    for name, v in [("stress", answers["stress"]), *((f"wellbeing[{i}]", w) for i, w in enumerate(wellbeing))]:
        if not is_int(v):
            errors.append(f"{name} must be an integer 1-10, got {v!r}")
        elif not 1 <= v <= 10:
            errors.append(f"{name}={v} is outside 1-10")
    if errors:
        raise DataError("answers", errors)
