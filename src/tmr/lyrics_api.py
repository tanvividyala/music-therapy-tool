"""Live lyric scores for the web app (FR-3, NFR-1, NFR-2).

Run from the repo root, next to the Vite dev server:

    PYTHONPATH=src python3 -m tmr.lyrics_api

POST /lyric-scores  {"tracks": [{"spotify_id", "title", "artist"}, ...]}  (max 40)
 -> {"scores": {spotify_id: {"status", "lyric_valence"?, "lyric_arousal"?, "emotions"?, "flags"?,
                             "llm_valence"?, "llm_arousal"?, "lyric_theme"?, "mood_tags"?}}}
    Genius lyrics, scored by the DistilRoBERTa emotion classifier and the theme
    keyword flags. No Claude call. (llm_* and mood_tags appear only on songs
    cached from before Claude moved to the playlist check.)
POST /verify-playlist  {"goal": {"name", "start", "end"},
                        "tracks": [{"spotify_id", "title", "artist", "stage", "mood"?, "audio"?}, ...]}  (max 40)
 -> {"verdicts": {spotify_id: {"fits", "reason", "mood_tags", "lyric_theme", "flags"}}, "llm": bool}
    One Claude call checks the whole finished playlist (tmr.llm_verify): mood
    tags and themes for each song, and which songs don't fit their stage. The
    app swaps those out. Empty verdicts when Claude is off or unavailable.
POST /sessions      {session}  (the app's record, frontend/src/storage.js)  -> 201 {"saved": session_id}
DELETE /sessions/<session_id>  -> {"deleted": bool}
    Stores the session and its playlist items in pilot.db (tmr.pilot; FT-1).
    Validated first; a bad record gets 400 and nothing is written. Write and
    delete only: there is no endpoint that reads sessions back (NFR-2).
GET  /health        -> {"ok": true, "genius": bool, "llm": bool, "llm_available": bool}

Claude is used once per playlist, not per song, so its cost doesn't grow with
the user's library (ridge and the classifier do the narrowing). If ANTHROPIC_API_KEY
is not set, or Claude stops answering (out of credits, bad key, rate limited;
tmr.llm_lyrics.ClaudeBreaker), the playlist is shown unchecked.

Lyric text is fetched from Genius and only ever held in memory: never written
to disk, logged or sent back (spec section 5). Recently read lyrics are kept in
memory for an hour so the playlist check needn't fetch them again. They are sent
to the Claude API for the check, without the title or artist. Only the derived
scores are cached on disk, in data/raw/live_lyric_scores_v3.json (gitignored),
so repeat requests are instant. The Genius token stays on this server, never in
the browser.
"""

import json
import os
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from dotenv import load_dotenv

from tmr.llm_lyrics import ClaudeBreaker, make_client
from tmr.llm_verify import verify_playlist
from tmr.lyrics import EMOTION_MODEL, find_lyrics, looks_english, score_song
from tmr.pilot import create_pilot, delete_session, save_session
from tmr.validate import DataError

ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")

PORT = int(os.environ.get("MUISO_LYRICS_PORT", "8787"))
ALLOWED_ORIGINS = set(filter(None, os.environ.get(
    "MUISO_ALLOWED_ORIGINS",
    "http://127.0.0.1:5173,https://tanvividyala.github.io",
).split(",")))
MAX_TRACKS = 40
WORKERS = 10  # songs fetched from Genius at once
# v3: entries also carry emotion probabilities, Claude's scores and mood tags.
CACHE_PATH = ROOT / "data" / "raw" / "live_lyric_scores_v3.json"
PILOT_DB = os.environ.get("MUISO_PILOT_DB", str(ROOT / "pilot.db"))   # gitignored (*.db)
_pilot_lock = threading.Lock()

_cache_lock = threading.Lock()
_model_lock = threading.Lock()
_cache = json.loads(CACHE_PATH.read_text()) if CACHE_PATH.exists() else {}
_genius = None
_classifier = None
_is_english = None
_client = None   # Anthropic client, or None when ANTHROPIC_API_KEY is not set
_breaker = ClaudeBreaker(cooldown=float(os.environ.get("MUISO_LLM_COOLDOWN", "900")))
AUDIO_KEYS = {"bpm", "energy", "valence", "danceability", "acousticness", "instrumentalness",
              "speechiness", "loudness", "mode"}
STAGES = {"match", "shift", "settle"}


class LyricMemory:
    """Recently read lyrics, in memory only (never on disk), so the playlist
    check can reuse what /lyric-scores just fetched. Oldest dropped first."""

    def __init__(self, max_items=3000, ttl=3600, clock=time.monotonic):
        self._items, self._max, self._ttl, self._clock = OrderedDict(), max_items, ttl, clock
        self._lock = threading.Lock()

    def put(self, key, text):
        with self._lock:
            self._items[key] = (self._clock(), text)
            self._items.move_to_end(key)
            while len(self._items) > self._max:
                self._items.popitem(last=False)

    def get(self, key):
        with self._lock:
            hit = self._items.get(key)
            if hit is None or self._clock() - hit[0] > self._ttl:
                self._items.pop(key, None)
                return None
            return hit[1]


_lyrics = LyricMemory()


def _setup():
    """Load Genius, the emotion classifier, language detection and Claude once."""
    global _genius, _classifier, _is_english, _client
    token = os.environ.get("GENIUS_ACCESS_TOKEN")
    if not token:
        raise SystemExit("GENIUS_ACCESS_TOKEN is not set in .env")
    os.environ.setdefault("USE_TF", "0")
    from langdetect import DetectorFactory, detect
    from lyricsgenius import Genius
    from transformers import pipeline

    DetectorFactory.seed = 0
    _genius = Genius(token, timeout=10, retries=1, sleep_time=0.2)
    _genius.verbose = False
    _classifier = pipeline("text-classification", model=EMOTION_MODEL, top_k=None, truncation=True)

    _is_english = lambda text: looks_english(text, detect)  # noqa: E731

    _client = make_client()


def _classify(chunk_list):
    with _model_lock:  # the pipeline is not thread-safe
        outs = _classifier(chunk_list)
    return [{d["label"]: d["score"] for d in out} for out in outs]


def _audio(track):
    """Only known numeric audio features from the request."""
    audio = track.get("audio") if isinstance(track.get("audio"), dict) else {}
    return {k: float(v) for k, v in audio.items() if k in AUDIO_KEYS and isinstance(v, (int, float))}


def _score_one(track):
    sid = track["spotify_id"]
    with _cache_lock:
        hit = _cache.get(sid)
    if hit is not None:
        return sid, hit
    try:
        result = score_song(_genius, _classify, track["title"], track["artist"], _is_english,
                            keep_text=lambda text: _lyrics.put(sid, text))
    except Exception:
        return sid, {"status": "error"}  # not cached: worth retrying later
    with _cache_lock:
        _cache[sid] = result
    return sid, result


def _save_cache():
    with _cache_lock:
        CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        CACHE_PATH.write_text(json.dumps(_cache))


def score_tracks(tracks):
    tracks = [t for t in tracks if t.get("spotify_id") and t.get("title") and t.get("artist")][:MAX_TRACKS]
    with ThreadPoolExecutor(WORKERS) as pool:
        scores = dict(pool.map(_score_one, tracks))
    _save_cache()
    return scores


def _lyric_text(track):
    """The song's lyric from memory, else from Genius (kept in memory). None if none."""
    sid = track["spotify_id"]
    text = _lyrics.get(sid)
    if text is None:
        with _cache_lock:
            known = (_cache.get(sid) or {}).get("status")
        if known in ("not_found", "rejected_match", "instrumental", "non_english"):
            return None   # already looked up: no usable lyric
        try:
            _, text = find_lyrics(_genius, track["title"], track["artist"], _is_english)
        except Exception:
            return None
        if text:
            _lyrics.put(sid, text)
    return text


def check_playlist(goal, tracks):
    """FR-3: one Claude call over the whole playlist -> {spotify_id: verdict}.
    Empty when Claude is off, unavailable or declines."""
    tracks = [t for t in tracks if t.get("spotify_id") and t.get("title") and t.get("artist")][:MAX_TRACKS]
    if not tracks or _client is None or not _breaker.available:
        return {}
    with ThreadPoolExecutor(WORKERS) as pool:
        texts = list(pool.map(_lyric_text, tracks))
    songs = [{"stage": t.get("stage") if t.get("stage") in STAGES else "",
              "mood": t.get("mood"), "audio": _audio(t), "lyrics": text}
             for t, text in zip(tracks, texts)]
    goal = {k: str(goal.get(k, ""))[:60] for k in ("name", "start", "end")} if isinstance(goal, dict) else {}
    try:
        verdicts = _breaker.call(verify_playlist, _client, goal, songs)
    except Exception:
        return {}   # breaker open, API error or timeout: the playlist is shown unchecked
    return {t["spotify_id"]: v for t, v in zip(tracks, verdicts or []) if v}


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "genius": _genius is not None, "llm": _client is not None,
                                     "llm_available": _client is not None and _breaker.available})
        self._json(404, {"error": "not found"})

    def _body(self):
        length = min(int(self.headers.get("Content-Length", "0")), 200_000)
        body = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(body, dict) or not isinstance(body.get("tracks", []), list):
            raise ValueError
        return body

    def _pilot(self, action, arg):
        """Run a pilot.db write; one connection per request, one writer at a time."""
        with _pilot_lock:
            conn = create_pilot(PILOT_DB)
            try:
                return action(conn, arg)
            finally:
                conn.close()

    def do_DELETE(self):
        if not self.path.startswith("/sessions/"):
            return self._json(404, {"error": "not found"})
        try:
            deleted = self._pilot(delete_session, self.path[len("/sessions/"):])
        except DataError as e:
            return self._json(400, {"error": str(e)})
        self._json(200, {"deleted": deleted})

    def do_POST(self):
        if self.path == "/sessions":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 200_000:
                    raise ValueError
                session = json.loads(self.rfile.read(length) or b"null")
                self._pilot(save_session, session)
            except (ValueError, json.JSONDecodeError) as e:   # DataError is a ValueError
                detail = str(e) if isinstance(e, DataError) else "expected a session object"
                return self._json(400, {"error": detail})
            print(f"pilot.db: saved session with {len(session.get('items', []))} items", flush=True)
            return self._json(201, {"saved": session["session_id"]})
        if self.path not in ("/lyric-scores", "/verify-playlist"):
            return self._json(404, {"error": "not found"})
        try:
            body = self._body()
        except (ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "expected {\"tracks\": [...]}"})
        tracks = [t for t in body.get("tracks", []) if isinstance(t, dict)]
        if self.path == "/verify-playlist":
            verdicts = check_playlist(body.get("goal"), tracks)
            misfits = sum(not v["fits"] for v in verdicts.values())
            print(f"playlist check: {len(verdicts)} songs, {misfits} misfits", flush=True)
            return self._json(200, {"verdicts": verdicts, "llm": bool(verdicts)})
        scores = score_tracks(tracks)
        counts = {}
        for v in scores.values():
            counts[v.get("status")] = counts.get(v.get("status"), 0) + 1
        print("lyric scores:", counts, flush=True)
        self._json(200, {"scores": scores})

    def log_message(self, fmt, *args):
        # Request line only (method, path, status). Never bodies.
        print(f"{self.address_string()} {fmt % args}", flush=True)


def main():
    print("Loading Genius client and emotion model (first run downloads ~330 MB)…")
    _setup()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("Claude playlist check:", "on" if _client else "off (no ANTHROPIC_API_KEY)")
    print(f"Muiso lyric scores on http://127.0.0.1:{PORT}  (allowed: {', '.join(sorted(ALLOWED_ORIGINS))})")
    server.serve_forever()


if __name__ == "__main__":
    main()
