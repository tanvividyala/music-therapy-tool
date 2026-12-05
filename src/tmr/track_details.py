"""Display details for catalog songs: album cover, album name, release year (FR-3, FR-4).

Demo mode has no Spotify login, so the app can't look covers up at run time.
This module fetches them once with the app's client credentials (no user data,
no user scopes, NFR-2) and the notebook writes them into catalog.json.

Spotify's batch /tracks endpoint is closed to Development Mode apps, so tracks
are fetched one at a time. Every response is cached in data/raw/spotify_track/
so a re-run only fetches new songs. Spotify no longer returns track popularity
here; popularity comes from the ReccoBeats track cache instead.

Run directly to add details to an existing catalog.json without re-running the
notebook:  python -m tmr.track_details
"""

import base64
import json
import os
import time
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "data" / "raw" / "spotify_track"
RECCO_CACHE = ROOT / "data" / "raw" / "reccobeats_track"
APP_CATALOG = ROOT / "frontend" / "public" / "catalog.json"

TOKEN_URL = "https://accounts.spotify.com/api/token"
TRACK_URL = "https://api.spotify.com/v1/tracks/{}"
COVER_PX = 300  # Spotify serves 640, 300 and 64; 300 is sharp at the app's 88 px on 2x screens


def client_token(client_id, client_secret):
    """App-only token (client credentials flow): reads the public catalog, no user data."""
    auth = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
    r = requests.post(TOKEN_URL, data={"grant_type": "client_credentials"},
                      headers={"Authorization": f"Basic {auth}"}, timeout=15)
    r.raise_for_status()
    return r.json()["access_token"]


def pick_cover(images, px=COVER_PX):
    """URL of the image closest to px wide, or None."""
    images = [i for i in images or [] if i.get("url")]
    if not images:
        return None
    return min(images, key=lambda i: abs((i.get("width") or px) - px))["url"]


def details_from_track(track):
    """The display fields kept from a Spotify track object. Missing fields are None."""
    if not track or not track.get("id"):
        return None
    album = track.get("album") or {}
    date = album.get("release_date") or ""
    return {
        "image": pick_cover(album.get("images")),
        "album": album.get("name") or None,
        "year": int(date[:4]) if date[:4].isdigit() else None,
        "explicit": bool(track.get("explicit")),
    }


def fetch_track(spotify_id, token, cache=CACHE, session=requests, pause=0.1):
    """Spotify track object for one ID, from the cache or the API. None if not found."""
    path = Path(cache) / f"{spotify_id}.json"
    if path.exists():
        return json.loads(path.read_text()) or None
    for attempt in range(5):
        try:
            r = session.get(TRACK_URL.format(spotify_id), headers={"Authorization": f"Bearer {token}"}, timeout=15)
        except requests.RequestException:
            if attempt == 4:
                return None  # not cached, so the next run tries again
            time.sleep(2 ** attempt)
            continue
        if r.status_code == 429:  # rate limited: wait as told
            time.sleep(int(r.headers.get("Retry-After", 2)) + 1)
            continue
        break
    if r.status_code in (400, 404):
        data = {}  # cache misses too, so they aren't asked again
    else:
        r.raise_for_status()
        data = r.json()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))
    time.sleep(pause)
    return data or None


def recco_popularity(spotify_id, cache=RECCO_CACHE):
    """Spotify popularity 0-100 from the ReccoBeats track cache, or None."""
    path = Path(cache) / f"{spotify_id}.json"
    try:
        return (json.loads(path.read_text()) or {}).get("popularity")
    except (OSError, ValueError):
        return None


def track_details(spotify_ids, client_id=None, client_secret=None, cache=CACHE, progress=True):
    """{spotify_id: details} for every ID Spotify knows. Fetches only uncached IDs."""
    client_id = client_id or os.getenv("SPOTIFY_CLIENT_ID")
    client_secret = client_secret or os.getenv("SPOTIFY_CLIENT_SECRET")
    ids = list(dict.fromkeys(i for i in spotify_ids if i))
    missing = [i for i in ids if not (Path(cache) / f"{i}.json").exists()]
    token = client_token(client_id, client_secret) if missing else None
    out = {}
    for n, sid in enumerate(ids):
        d = details_from_track(fetch_track(sid, token, cache=cache))
        if d:
            out[sid] = d
        if progress and missing and n % 200 == 0:
            print(f"  track details {n}/{len(ids)}")
    return out


def add_details(songs, details, popularity=recco_popularity):
    """Copies of the catalog songs with display details and popularity added."""
    out = []
    for s in songs:
        d = details.get(s.get("spotify_id")) or {}
        pop = popularity(s.get("spotify_id")) if s.get("spotify_id") else None
        out.append({**s, **{k: v for k, v in d.items() if v is not None}, "popularity": pop})
    return out


def main():
    from dotenv import load_dotenv

    load_dotenv(ROOT / ".env")
    payload = json.loads(APP_CATALOG.read_text())
    details = track_details([s.get("spotify_id") for s in payload["songs"]])
    payload["songs"] = add_details(payload["songs"], details)
    payload["meta"]["track_details"] = "spotify (client credentials) + reccobeats popularity"
    APP_CATALOG.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False))
    with_cover = sum(1 for s in payload["songs"] if s.get("image"))
    print(f"{with_cover}/{len(payload['songs'])} songs have a cover; wrote {APP_CATALOG.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
