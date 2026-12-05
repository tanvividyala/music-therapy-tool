"""Playlist planner. Covers part of FR-3 (order songs by the iso principle)."""

import math

from tmr import config
from tmr.scoring import song_score
from tmr.validate import DURATION_RANGE, UNIT, DataError, check_records

CANDIDATE_RULES = {
    "valence": ("num", True, UNIT),
    "arousal": ("num", True, UNIT),
    "duration_min": ("num", True, DURATION_RANGE),
}


def _distance(song, point):
    return math.hypot(song["valence"] - point[0], song["arousal"] - point[1])


def _stage(index, total):
    """Name the session stage for a position: match, shift or settle (FR-4)."""
    third = total / 3
    if index < third:
        return "match"
    if index < 2 * third:
        return "shift"
    return "settle"


# Within this distance on the mood grid a song counts as close in its
# explanation. Roughly the mood model's typical error (held-out MAE 0.2-0.3),
# so explanations use words, not distances with false precision.
CLOSE = 0.25


def _explain(song, stage, start, goal):
    """One-sentence explanation (FR-3), mirroring explain() in planner.js."""
    if stage == "match":
        near = _distance(song, start) <= CLOSE
        where = "sits close to" if near else "is the closest available match to"
        return f"Match stage: this song {where} how you feel right now, so it meets you where you are."
    if stage == "shift":
        return "Shift stage: this song moves you a step further toward your goal."
    near = _distance(song, goal) <= CLOSE
    where = "is close to your goal mood" if near else "is as close to your goal mood as the available songs get"
    return f"Settle stage: this song {where}, helping you settle there."


def order_playlist(candidates, start, goal, length, genres=None):
    """Pick and order songs so the playlist moves from start toward goal.

    candidates: list of dicts with "valence", "arousal" (-1..+1) and
                "duration_min" (minutes). Extra keys are kept.
    start, goal: (valence, arousal) points.
    length: session length in minutes.
    genres: the user's picked genres. When given (even empty), each song between
            the first and last is chosen from its neighbourhood in the iso order
            by song_score: lyric calmness, BPM and genre match (FR-3). Candidates
            then also need "bpm". When None, songs are evenly spaced.

    Returns a NEW list of song dicts in playlist order, each with an added
    "explanation". The candidates list and its dicts are not modified.

    FIRST-VERSION METHOD:
      1. Sort all candidates by distance to the goal, farthest first, so the
         distance to the goal never increases down the list.
      2. Pick evenly spaced songs across that order until the total time is
         close to length.
      3. Trim or add songs so the total is within the tolerance (NFR-5).
    The first song is the one nearest start (among songs that leave enough
    music after them), and songs farther from the goal than it are dropped.
    If the pool is too short to fill the session, it
    returns as many songs as it has.
    """
    if not (isinstance(length, (int, float)) and length > 0):
        raise DataError("order_playlist", [f"length must be a positive number of minutes, got {length!r}"])
    if not candidates:
        return []
    check_records(candidates, CANDIDATE_RULES, "order_playlist candidates")
    ordered = sorted(candidates, key=lambda s: _distance(s, goal), reverse=True)
    tol = config.LENGTH_TOLERANCE_MIN

    # UT-3: the opener is the song nearest the start anywhere in the pool (not
    # just the one farthest from the goal), among songs that leave enough music
    # after them to fill the session. Songs farther from the goal than the
    # opener can't follow it without breaking the iso order, so they are dropped.
    after = [s["duration_min"] for s in ordered]
    for j in range(len(after) - 2, -1, -1):
        after[j] += after[j + 1]
    can = [j for j in range(len(ordered)) if j == 0 or after[j] >= length - tol]
    opener = min(can, key=lambda j: _distance(ordered[j], start))
    pool = ordered[opener:]
    n = len(pool)
    avg = sum(s["duration_min"] for s in pool) / n
    k = max(2, round(length / avg))
    k = min(k, n)

    if k == 1:
        chosen = [0]
    else:
        chosen = sorted({round(i * (n - 1) / (k - 1)) for i in range(k)})

    # FR-3: within half a step of each evenly spaced pick, take the best-scoring
    # song. Picks stay in increasing order, so the distance to the goal still
    # never rises, and the first and last songs don't move.
    if genres is not None and len(chosen) > 2:
        w = max(1, (n - 1) // (2 * (len(chosen) - 1)))
        refined = [chosen[0]]
        for slot in range(1, len(chosen) - 1):
            t = chosen[slot]
            lo = max(refined[-1] + 1, t - w)
            hi = min(t + w, n - 1 - (len(chosen) - 1 - slot))
            refined.append(max(range(lo, hi + 1), key=lambda j: (song_score(pool[j], start, goal, genres), -abs(j - t))))
        chosen = refined + [chosen[-1]]

    def total(indices):
        return sum(pool[i]["duration_min"] for i in indices)

    # Too long: drop the middle-most song (keeps both ends of the path).
    while total(chosen) > length + tol and len(chosen) > 2:
        chosen.pop(len(chosen) // 2)

    # Too short: add the first unused song that still fits.
    if total(chosen) < length - tol:
        for i in range(n):
            if i in chosen:
                continue
            if total(chosen) + pool[i]["duration_min"] <= length + tol:
                chosen.append(i)
                chosen.sort()
            if total(chosen) >= length - tol:
                break

    picked = [pool[i] for i in sorted(chosen)]
    result = []
    for idx, song in enumerate(picked):
        stage = _stage(idx, len(picked))
        explanation = _explain(song, stage, start, goal)
        result.append(dict(song, explanation=explanation))
    return result
