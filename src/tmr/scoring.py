"""Song scoring. Covers part of FR-3 (score candidate songs on calmness)."""

from tmr.validate import DataError, is_missing


def _clamp(x, low, high):
    return max(low, min(high, x))


def calm_score(song):
    """Return how calming a song is, from -1 (not calming) to +1 (very calming).

    song is a dict with:
        "bpm": tempo in beats per minute
        "est_arousal" or "muse_arousal": energy on a -1..+1 scale
        "llm_valence": Claude's lyric mood on -1..+1 (preferred), or
        "lyric_valence": the emotion classifier's lyric mood; both None for instrumentals

    FIRST-VERSION FORMULA (simple on purpose, easy to explain):
        arousal term = -arousal           (lower energy is calmer)
        tempo term   = +1 at 50 BPM, falling to -1 at 150 BPM or faster
        lyric term   = llm_valence, else lyric_valence (more positive lyrics are calmer)
    With lyrics:    0.4*arousal + 0.3*tempo + 0.3*lyric
    Instrumental:   0.5*arousal + 0.5*tempo  (no lyric score available)

    Genre is not used yet (TODO). The weights are guesses to be tuned.
    This function only reads the song. It never changes it.
    """
    arousal = song.get("est_arousal")
    if is_missing(arousal):
        arousal = song.get("muse_arousal")
    bpm = song.get("bpm")
    problems = []
    if is_missing(arousal) or not -1 <= arousal <= 1:
        problems.append(f"needs est_arousal or muse_arousal in [-1, 1], got {arousal!r}")
    if is_missing(bpm) or bpm <= 0:
        problems.append(f"needs a positive bpm, got {bpm!r}")
    if problems:
        raise DataError("calm_score", problems)

    arousal_term = -arousal
    tempo_term = 1 - 2 * _clamp((bpm - 50) / 100, 0.0, 1.0)

    # Claude's reading of the lyrics when present (it catches irony and
    # storytelling), else the emotion classifier's.
    lyric = song.get("llm_valence")
    if is_missing(lyric):
        lyric = song.get("lyric_valence")
    if is_missing(lyric):
        score = 0.5 * arousal_term + 0.5 * tempo_term
    else:
        score = 0.4 * arousal_term + 0.3 * tempo_term + 0.3 * lyric

    return _clamp(score, -1.0, 1.0)


def _norm_genre(g):
    """Lowercase, hyphens/underscores as spaces: "Hip-Hop" and "hip hop" agree."""
    return " ".join(str(g or "").lower().replace("-", " ").replace("_", " ").split())


def genre_match(song, genres):
    """FR-3 genre match, 0 or 1 (mirrors genreMatch in frontend/src/logic/scoring.js).

    Genre is one TEXT field (spec open question), so a match is a substring
    either way: "indie rock" matches a picked "rock" and the other way round.
    No picked genres, or a song with no known genre, never matches.
    """
    g = _norm_genre(song.get("genre"))
    if not genres or not g or g == "unknown":
        return 0
    return int(any((x := _norm_genre(raw)) and (x in g or g in x) for raw in genres))


GENRE_WEIGHT = 0.3   # same as the app's quality score (frontend/src/logic/api.js)


def song_score(song, start, goal, genres=()):
    """FR-3: one score from lyric calmness, BPM and genre match (higher = better pick).

    calm_score (lyrics, BPM, energy) counts in the direction of travel: calmer
    songs score higher when the goal is lower energy than the start, livelier
    ones when it is higher. Genre match adds GENRE_WEIGHT.
    """
    direction = (start[1] > goal[1]) - (start[1] < goal[1])   # +1 calming, -1 energising
    scored = song
    if song.get("est_arousal") is None and song.get("muse_arousal") is None and "arousal" in song:
        scored = {**song, "est_arousal": song["arousal"]}       # planner candidates carry "arousal"
    return direction * calm_score(scored) + GENRE_WEIGHT * genre_match(song, genres)
