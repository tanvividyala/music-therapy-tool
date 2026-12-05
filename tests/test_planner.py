"""UT-3: Iso ordering (FR-3), using the Calm route."""

import copy
import math
import re

from tmr.planner import order_playlist
from tmr.questionnaire import route_points

START, GOAL = route_points("Calm")  # (-0.4, 0.6) to (0.4, -0.4)
LENGTH = 30


def make_candidates():
    """20 songs spread along the path from START to GOAL, over 30 min in total."""
    durations = [3.0, 3.5, 4.0, 3.2]
    songs = []
    for i in range(20):
        t = i / 19
        songs.append({
            "song_id": i,
            "valence": START[0] + t * (GOAL[0] - START[0]),
            "arousal": START[1] + t * (GOAL[1] - START[1]),
            "duration_min": durations[i % 4],
        })
    return songs


def dist(song, point):
    return math.hypot(song["valence"] - point[0], song["arousal"] - point[1])


def test_ut3_iso_ordering():
    candidates = make_candidates()
    assert sum(s["duration_min"] for s in candidates) > LENGTH

    playlist = order_playlist(candidates, START, GOAL, length=LENGTH)

    # First track is closest to start, last track is closest to goal.
    assert dist(playlist[0], START) == min(dist(s, START) for s in playlist)
    assert dist(playlist[-1], GOAL) == min(dist(s, GOAL) for s in playlist)

    # Distance to the goal never increases between tracks.
    goal_distances = [dist(s, GOAL) for s in playlist]
    assert all(a >= b for a, b in zip(goal_distances, goal_distances[1:]))

    # Total duration within 27 to 33 minutes (NFR-5).
    total = sum(s["duration_min"] for s in playlist)
    assert 27 <= total <= 33

    # Every track has a non-empty explanation (FR-3).
    assert all(s["explanation"].strip() for s in playlist)


def test_ut3_candidate_pool_is_unmodified():
    candidates = make_candidates()
    before = copy.deepcopy(candidates)
    result = order_playlist(candidates, START, GOAL, length=LENGTH)
    assert isinstance(result, list)
    assert candidates == before


def test_explanations_use_words_not_distances():
    playlist = order_playlist(make_candidates(), START, GOAL, 30)
    assert all(not re.search(r"\d\.\d", s["explanation"]) for s in playlist)


def test_ut3_empty_pool_returns_empty_playlist():
    assert order_playlist([], START, GOAL, length=LENGTH) == []


def test_ut3_short_pool_returns_what_it_has_in_iso_order():
    pool = make_candidates()[:5]                 # 17 minutes, less than 30
    playlist = order_playlist(pool, START, GOAL, length=LENGTH)
    assert 0 < len(playlist) <= 5
    d = [dist(s, GOAL) for s in playlist]
    assert d == sorted(d, reverse=True)
    assert all(s["explanation"].strip() for s in playlist)


def test_ut3_all_session_lengths_within_tolerance():
    # NFR-5 for every length the questionnaire offers, from a pool long enough for 60 min.
    songs = []
    for i in range(40):
        t = i / 39
        songs.append({"song_id": i, "valence": START[0] + t * (GOAL[0] - START[0]),
                      "arousal": START[1] + t * (GOAL[1] - START[1]), "duration_min": 3.0 + (i % 3) * 0.5})
    for length in (30, 45, 60):
        playlist = order_playlist(songs, START, GOAL, length=length)
        assert length - 3 <= sum(s["duration_min"] for s in playlist) <= length + 3


def test_ut3_one_very_long_track_does_not_break_the_length():
    # The shipped catalog has a 68-minute track; it can't fit a 30-minute session.
    pool = make_candidates() + [{"song_id": 99, "valence": 0.0, "arousal": 0.1, "duration_min": 67.9}]
    playlist = order_playlist(pool, START, GOAL, length=LENGTH)
    assert 27 <= sum(s["duration_min"] for s in playlist) <= 33


def test_ut3_bad_candidates_raise():
    import pytest
    from tmr.validate import DataError
    good = make_candidates()
    for bad in ({**good[0], "valence": 1.4}, {**good[0], "duration_min": 0},
                {k: v for k, v in good[0].items() if k != "arousal"}):
        with pytest.raises(DataError):
            order_playlist([bad, *good[1:]], START, GOAL, length=LENGTH)
    with pytest.raises(DataError):
        order_playlist(good, START, GOAL, length=0)


def scored_candidates():
    """Pairs of songs at the same mood point: one rock, one jazz, same tempo."""
    songs = []
    for i in range(20):
        t = i / 19
        point = {"valence": START[0] + t * (GOAL[0] - START[0]), "arousal": START[1] + t * (GOAL[1] - START[1])}
        for g, off in (("rock", 0.0), ("jazz", 0.001)):
            songs.append({"song_id": f"{g}{i}", "genre": g, "bpm": 90, "duration_min": 3.0,
                          **{**point, "valence": point["valence"] + off}})
    return songs


def test_fr3_genre_match_picks_the_users_genre_and_keeps_iso_order():
    for picked in ("rock", "jazz"):
        playlist = order_playlist(scored_candidates(), START, GOAL, length=LENGTH, genres=[picked])
        middle = playlist[1:-1]
        assert sum(s["genre"] == picked for s in middle) == len(middle)
        d = [dist(s, GOAL) for s in playlist]
        assert d == sorted(d, reverse=True)
        assert 27 <= sum(s["duration_min"] for s in playlist) <= 33
        assert dist(playlist[0], START) == min(dist(s, START) for s in playlist)
        assert dist(playlist[-1], GOAL) == min(dist(s, GOAL) for s in playlist)


def test_fr3_calmer_songs_win_on_a_calming_route():
    songs = scored_candidates()
    for s in songs:
        s["genre"] = "pop"
        s["bpm"] = 60 if s["song_id"].startswith("rock") else 150
    playlist = order_playlist(songs, START, GOAL, length=LENGTH, genres=[])
    assert all(s["bpm"] == 60 for s in playlist[1:-1])


def test_fr3_without_genres_the_order_is_unchanged():
    assert order_playlist(make_candidates(), START, GOAL, length=LENGTH) == \
        order_playlist(make_candidates(), START, GOAL, length=LENGTH, genres=None)
