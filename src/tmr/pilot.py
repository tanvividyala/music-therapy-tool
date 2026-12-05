"""pilot.db: sessions and playlist items (see Data Models in the spec).

The web app sends each session here through the local Python service
(POST /sessions in tmr.lyrics_api), so FT-1's postcondition holds: the session
and its playlist items are in pilot.db, positions in order.

Privacy (NFR-2): a session_id is a random UUID with no link to any identity,
and the service only writes and deletes. Nothing reads sessions back out.
Questionnaire answers are sensitive, so every record is validated before it is
written (types, ranges, missing values; tmr.validate).

song_id is the catalog's integer ID, or "spotify:<track id>" for a song from
the user's own listening that isn't in the catalog (SQLite keeps it as text).
"""

import re
import sqlite3

from tmr.config import ROUTES
from tmr.validate import UNIT, DataError, is_int, check_records, is_missing

SESSIONS_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    session_id    TEXT PRIMARY KEY,  -- random UUID, no link to any identity
    consent       BOOLEAN,           -- unused, always NULL (left over from the removed pilot)
    crisis_shown  BOOLEAN,
    pre_valence   REAL,
    pre_arousal   REAL,
    pre_stress    INTEGER,
    goal          TEXT,
    condition     TEXT,              -- unused, always NULL (left over from the removed pilot)
    post_valence  REAL,              -- unused, always NULL
    post_arousal  REAL,
    post_stress   INTEGER
);
"""

PLAYLIST_ITEMS_SCHEMA = """
CREATE TABLE IF NOT EXISTS playlist_items (
    session_id   TEXT,
    position     INTEGER,
    song_id      INTEGER,
    explanation  TEXT,
    PRIMARY KEY (session_id, position),
    FOREIGN KEY (session_id) REFERENCES sessions (session_id) ON DELETE CASCADE
);
"""

SESSION_COLUMNS = ["session_id", "consent", "crisis_shown", "pre_valence", "pre_arousal", "pre_stress",
                   "goal", "condition", "post_valence", "post_arousal", "post_stress"]

UNUSED_COLUMNS = ("consent", "condition", "post_valence", "post_arousal", "post_stress")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SPOTIFY_SONG = re.compile(r"spotify:[0-9A-Za-z]{22}")
MAX_ITEMS = 60          # a 60-minute session has ~20 songs; far more is not a real session
MAX_EXPLANATION = 300   # one sentence (FR-3)


def create_pilot(path="pilot.db"):
    """Create pilot.db with both tables and return the connection."""
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(SESSIONS_SCHEMA)
    conn.execute(PLAYLIST_ITEMS_SCHEMA)
    conn.commit()
    return conn


def validate_session(session):
    """Check a session record from the app before it is stored. Raises DataError."""
    if not isinstance(session, dict):
        raise DataError("session", ["must be an object"])
    errors = []
    sid = session.get("session_id")
    if not (isinstance(sid, str) and UUID.fullmatch(sid)):
        errors.append(f"session_id must be a lowercase UUID, got {sid!r}")
    if not isinstance(session.get("crisis_shown"), bool):
        errors.append(f"crisis_shown must be true or false, got {session.get('crisis_shown')!r}")
    # Spec: left over from the removed pilot, always NULL.
    for col in UNUSED_COLUMNS:
        if not is_missing(session.get(col)):
            errors.append(f"{col} is unused and must be null, got {session.get(col)!r}")
    for col, required in (("pre_valence", True), ("pre_arousal", True)):
        v = session.get(col)
        if is_missing(v):
            if required:
                errors.append(f"{col} is missing")
        elif isinstance(v, bool) or not isinstance(v, (int, float)) or not UNIT[0] <= v <= UNIT[1]:
            errors.append(f"{col} must be a number in [-1, 1], got {v!r}")
    v = session.get("pre_stress")
    if is_missing(v):
        errors.append("pre_stress is missing")
    elif not is_int(v) or not 1 <= v <= 10:
        errors.append(f"pre_stress must be an integer 1-10, got {v!r}")
    if session.get("goal") not in ROUTES:
        errors.append(f"goal must be one of {sorted(ROUTES)}, got {session.get('goal')!r}")

    items = session.get("items", [])
    if not isinstance(items, list):
        errors.append("items must be a list")
        items = []
    if len(items) > MAX_ITEMS:
        errors.append(f"{len(items)} items is more than {MAX_ITEMS}")
    if items:
        rules = {"position": ("int", True, None), "explanation": ("str", True, None)}
        try:
            check_records(items, rules, "items")
        except DataError as e:
            errors.extend(e.errors)
        positions = [it.get("position") for it in items]
        if positions != list(range(len(items))):
            errors.append(f"positions must be 0..{len(items) - 1} in order, got {positions[:10]}")
        for i, it in enumerate(items):
            song = it.get("song_id")
            if not (is_int(song) or (isinstance(song, str) and SPOTIFY_SONG.fullmatch(song))):
                errors.append(f"item {i}: song_id must be a catalog integer or 'spotify:<id>', got {song!r}")
            if isinstance(it.get("explanation"), str) and len(it["explanation"]) > MAX_EXPLANATION:
                errors.append(f"item {i}: explanation is longer than {MAX_EXPLANATION} characters")
    if errors:
        raise DataError("session", errors)


def save_session(conn, session):
    """Insert (or replace) a session and its playlist items, in one transaction.

    session uses the app's record shape (frontend/src/storage.js): the sessions
    columns plus items = [{position, song_id, explanation, ...}]. Other keys,
    such as created_at or track display details, are not stored.
    """
    validate_session(session)
    row = [session.get(c) for c in SESSION_COLUMNS]
    items = session.get("items", [])
    with conn:
        conn.execute("DELETE FROM playlist_items WHERE session_id = ?", (session["session_id"],))
        conn.execute(f"INSERT OR REPLACE INTO sessions ({', '.join(SESSION_COLUMNS)}) "
                     f"VALUES ({', '.join('?' * len(SESSION_COLUMNS))})", row)
        conn.executemany(
            "INSERT INTO playlist_items (session_id, position, song_id, explanation) VALUES (?, ?, ?, ?)",
            [(session["session_id"], it["position"], it["song_id"], it["explanation"]) for it in items])


def delete_session(conn, session_id):
    """Remove a session and its items (the user deleted it, or all their data). Returns True if it existed."""
    if not (isinstance(session_id, str) and UUID.fullmatch(session_id)):
        raise DataError("session", [f"session_id must be a lowercase UUID, got {session_id!r}"])
    with conn:
        conn.execute("DELETE FROM playlist_items WHERE session_id = ?", (session_id,))
        return conn.execute("DELETE FROM sessions WHERE session_id = ?", (session_id,)).rowcount > 0
