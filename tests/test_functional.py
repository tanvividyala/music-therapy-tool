"""Functional tests FT-1 to FT-3, the Python side.

The screens run in the web app, so the UI steps are tested there with Spotify
faked at the network boundary:
    FT-1  frontend/src/App.test.jsx, acceptance.test.jsx  (login -> disclaimer -> questionnaire -> playlist,
          and the app sending the session to POST /sessions)
    FT-2  frontend/src/App.test.jsx, acceptance.test.jsx  (crisis screen before any playlist)
    FT-3  frontend/src/acceptance.test.jsx                (stays signed in; saved playlist = same tracks, same order)

Here: the postconditions that land in pilot.db. The real HTTP service
(tmr.lyrics_api) runs on a spare port with an empty pilot.db, and gets the
exact session records the app sends.
"""

import json
import sqlite3
import threading
import urllib.error
import urllib.request
import uuid
from http.server import ThreadingHTTPServer

import pytest

from tmr import lyrics_api


@pytest.fixture
def service(tmp_path, monkeypatch):
    db = tmp_path / "pilot.db"
    monkeypatch.setattr(lyrics_api, "PILOT_DB", str(db))
    server = ThreadingHTTPServer(("127.0.0.1", 0), lyrics_api.Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}", db
    server.shutdown()
    server.server_close()


def call(url, method="POST", body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def rows(db, sql, *args):
    conn = sqlite3.connect(db)
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


def app_session(n_items=8, **over):
    """A session exactly as frontend/src/App.jsx builds it for FT-1's inputs."""
    sid = str(uuid.uuid4())
    items = [{"position": i, "song_id": 1000 + i if i % 3 else f"spotify:{'A' * 21}{i}",
              "explanation": f"Stage {i}: this song moves you a step toward your goal.",
              "track": {"title": f"Song {i}", "artist": "Someone"}}   # display details: not stored
             for i in range(n_items)]
    s = {"session_id": sid, "created_at": "2026-12-04T10:00:00.000Z", "consent": None,
         "pre_valence": -0.4, "pre_arousal": 0.6, "pre_stress": 6, "goal": "Calm",
         "post_valence": None, "post_arousal": None, "post_stress": None,
         "crisis_shown": False, "condition": None, "items": items}
    s.update(over)
    return s


def test_ft1_session_and_items_stored_in_pilot_db_in_order(service):
    url, db = service
    s = app_session()
    status, body = call(f"{url}/sessions", body=s)
    assert (status, body) == (201, {"saved": s["session_id"]})

    stored = rows(db, "SELECT crisis_shown, pre_valence, pre_arousal, pre_stress, goal, consent, condition, post_valence, post_arousal, post_stress FROM sessions "
                      "WHERE session_id = ?", s["session_id"])
    assert stored == [(0, -0.4, 0.6, 6, "Calm", None, None, None, None, None)]   # pilot leftovers stay NULL
    items = rows(db, "SELECT position, song_id, explanation FROM playlist_items WHERE session_id = ? "
                     "ORDER BY rowid", s["session_id"])
    assert [p for p, _, _ in items] == list(range(8))                 # positions in order
    assert [sid for _, sid, _ in items] == [it["song_id"] for it in s["items"]]
    assert all(e.strip() for _, _, e in items)                       # every track has an explanation


def test_ft1_saving_again_replaces_rather_than_duplicates(service):
    url, db = service
    s = app_session()
    call(f"{url}/sessions", body=s)
    call(f"{url}/sessions", body={**s, "items": s["items"][:3]})
    assert rows(db, "SELECT COUNT(*) FROM sessions") == [(1,)]
    assert rows(db, "SELECT COUNT(*) FROM playlist_items") == [(3,)]


def test_ft2_crisis_return_stores_crisis_shown_and_no_items(service):
    url, db = service
    s = app_session(n_items=0, crisis_shown=True, pre_stress=10)
    assert call(f"{url}/sessions", body=s)[0] == 201
    assert rows(db, "SELECT crisis_shown FROM sessions") == [(1,)]
    assert rows(db, "SELECT COUNT(*) FROM playlist_items") == [(0,)]


def test_ft2_crisis_then_continue_stores_the_playlist(service):
    url, db = service
    s = app_session(crisis_shown=True, pre_stress=10)
    assert call(f"{url}/sessions", body=s)[0] == 201
    assert rows(db, "SELECT crisis_shown FROM sessions") == [(1,)]
    assert rows(db, "SELECT COUNT(*) FROM playlist_items") == [(8,)]


@pytest.mark.parametrize("bad", [
    {"pre_stress": 11},
    {"pre_valence": 1.5},
    {"pre_arousal": None},
    {"goal": "Hype"},                                  # no route
    {"condition": "shuffled"},                         # pilot leftovers must stay NULL
    {"consent": True},
    {"post_stress": 4},
    {"crisis_shown": "no"},
    {"session_id": "alice@example.com"},               # never an identity
    {"items": [{"position": 1, "song_id": 1, "explanation": "x"}]},           # positions must start at 0
    {"items": [{"position": 0, "song_id": "Song title", "explanation": "x"}]},
    {"items": [{"position": 0, "song_id": 1, "explanation": ""}]},            # FR-3: never empty
    {"items": [{"position": 0, "song_id": 1, "explanation": "la " * 200}]},   # no lyric text
])
def test_bad_sessions_are_rejected_and_nothing_is_written(service, bad):
    url, db = service
    status, body = call(f"{url}/sessions", body=app_session(**bad))
    assert status == 400 and body["error"]
    assert rows(db, "SELECT COUNT(*) FROM sessions") == [(0,)]


def test_malformed_body_is_a_400(service):
    url, _ = service
    req = urllib.request.Request(f"{url}/sessions", data=b"{not json", method="POST")
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(req, timeout=5)
    assert e.value.code == 400
    assert call(f"{url}/sessions", body=[1, 2])[0] == 400


def test_delete_removes_the_session_and_its_items(service):
    url, db = service
    keep, gone = app_session(), app_session()
    call(f"{url}/sessions", body=keep)
    call(f"{url}/sessions", body=gone)
    assert call(f"{url}/sessions/{gone['session_id']}", method="DELETE") == (200, {"deleted": True})
    assert call(f"{url}/sessions/{gone['session_id']}", method="DELETE") == (200, {"deleted": False})
    assert rows(db, "SELECT session_id FROM sessions") == [(keep["session_id"],)]
    assert rows(db, "SELECT COUNT(*) FROM playlist_items WHERE session_id = ?", gone["session_id"]) == [(0,)]
    assert call(f"{url}/sessions/not-a-uuid", method="DELETE")[0] == 400


def test_nfr2_sessions_cannot_be_read_back(service):
    url, _ = service
    s = app_session()
    call(f"{url}/sessions", body=s)
    for path in ("/sessions", f"/sessions/{s['session_id']}"):
        assert call(f"{url}{path}", method="GET")[0] == 404


def test_cors_allows_only_the_app(service):
    url, _ = service
    for origin, allowed in (("https://tanvividyala.github.io", True), ("https://evil.example", False)):
        req = urllib.request.Request(f"{url}/sessions", method="OPTIONS", headers={"Origin": origin})
        with urllib.request.urlopen(req, timeout=5) as res:
            assert (res.headers.get("Access-Control-Allow-Origin") == origin) is allowed
            if allowed:
                assert "DELETE" in res.headers["Access-Control-Allow-Methods"]
