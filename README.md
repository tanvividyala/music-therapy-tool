# Muiso
Muiso takes a user's mood, stress level and goal (such as winding down or focusing) from a short questionnaire and builds a Spotify playlist scored on calming lyrics, tempo (BPM) and genre. Following the iso principle from music therapy (hence our name, Mu**iso**!), the playlist starts where the user is and gradually moves toward their goal, with an explanation for each song. It is meant for students and anyone who uses music to manage stress, anxiety or sleep, and music therapists can use it as a starting point for session playlists.

Live app: https://tanvividyala.github.io/music-therapy-tool/

### Spotify login is limited to allowlisted accounts

The app's Spotify integration runs in Spotify's **Development Mode**. In Development Mode, only Spotify accounts that the app owner has added under **User Management** in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) can use the Spotify Web API. Spotify also caps how many accounts can be added. Anyone else can still log in, but Spotify then rejects the app's requests. The error looks like:

> Spotify API 403 on /me: Check settings on developer.spotify.com/dashboard, the user may not be registered.

- **To get access:** ask the app owner to add the email of your Spotify account under the app's Settings → User Management. Then log out of Muiso (or clear the site's data) and log in again.
- **Without access:** choose **Continue in demo mode (no Spotify)** on the login screen. The questionnaire, crisis safeguard and playlist generation all work. Saving to Spotify (FR-5) and pre-filling genres and artists from Spotify do not.
- **Testing:** the automated tests fake Spotify, so they need no account. Trying FT-3 (Save to Spotify) and the Spotify steps of FT-1 by hand needs an allowlisted account.
- **Running your own copy:** register your own app in the dashboard. Add your deployed URL (for local dev, `http://127.0.0.1:5173/music-therapy-tool/`) as a redirect URI, add yourself under User Management, and set `VITE_SPOTIFY_CLIENT_ID` in `frontend/.env.local`.

To open the app to the public, Spotify has to approve **extended quota mode**, which it currently grants only to registered organizations. Sharing one Spotify account, or routing other users' requests through one account's token, would break Spotify's terms, so the app does neither.

## Project structure

```
music-therapy-tool/
├── frontend/                  Web app (React + Vite), deployed to GitHub Pages
│   ├── index.html             Page shell, including the GetSongBPM credit link
│   ├── public/catalog.json    Song catalog exported by the notebook (no lyric text)
│   ├── scripts/benchmark.mjs  Scaling benchmark (see M3/scaling.md)
│   └── src/
│       ├── App.jsx            Screen flow: login → disclaimer → questionnaire → [crisis] → playlist → session
│       ├── screens/           One file per screen (questionnaire, playlist, guided session, history, crisis)
│       ├── components/        Mood grid, mood ribbon and wellbeing sliders
│       ├── logic/             JavaScript ports of the Python logic: the learned mood model, scoring,
│       │                      playlist ordering, distress check, and catalog loading
│       ├── spotify.js         Spotify login (PKCE) and saving playlists
│       ├── storage.js         Answers and mood ratings, kept per user on their device
│       └── config.js          Mirrors src/tmr/config.py (routes, distress rule, Spotify scopes)
├── M3/scaling.md             Measured scaling results
├── notebooks/
│   └── 01_build_catalog.ipynb Data pipeline: MuSe → audio features (ReccoBeats) → lyrics (Genius)
│                              → lyric emotion scores and Claude's reading → learned mood model
│                              → catalog.db and catalog.json
├── src/tmr/                   Python core (tmr = Therapeutic Music Recommender)
│   ├── config.py              Session lengths, mood routes, distress rule, per-goal BPM ranges
│   ├── questionnaire.py       Distress check for the crisis safeguard
│   ├── mood_model.py          Learned mood model (valence, arousal) for any song; mirrored in the browser
│   ├── lyrics.py              Lyric fetching, cleaning and emotion-classifier scores
│   ├── llm_lyrics.py          Claude reads lyrics and rates their mood (catalog build; needs ANTHROPIC_API_KEY)
│   ├── llm_tags.py            Claude tags songs the way Last.fm listeners do (catalog build)
│   ├── llm_verify.py          Claude checks each finished playlist in one call: mood tags, misfit songs
│   ├── lyrics_api.py          Local service that scores lyrics live and runs the Claude check for the web app
│   ├── scoring.py             Calm score from arousal, tempo and lyrics
│   ├── planner.py             Orders songs from the listener's mood toward their goal
│   ├── track_details.py       Album covers, album names and release years for catalog songs
│   ├── validate.py            Input data checks: types, ranges, missing values and joins
│   ├── catalog.py             catalog.db schema (songs table)
│   └── pilot.py               pilot.db: sessions and playlist items, validated before they are stored
├── tests/                     Unit tests (UT-1 to UT-3, mood model, lyric scoring, Claude checks, data validation)
├── data/                      Datasets and API caches (gitignored; not stored in the repo)
├── models/                    Saved learned mood model (built by the notebook; not committed)
├── model_explanation.md       How songs are scored for mood, with the research behind it
├── spec.md                    Project spec: requirements, routes, data models and test cases
├── requirements.txt           Python dependencies, pinned (tests, lyrics service, notebook)
├── requirements-test.txt      The pinned subset CI installs to run the tests
└── .env.example               Template for API keys (copy to .env, which is gitignored)
```

## Installing and running

### Environment

- **Python 3.11.** Every dependency is pinned in `requirements.txt` (`requirements-test.txt` is the smaller set CI uses for tests).
- **Node 22.** Frontend dependencies are pinned by `frontend/package-lock.json`; install with `npm ci`, which installs exactly those versions.

```
git clone https://github.com/tanvividyala/music-therapy-tool.git
cd music-therapy-tool
python3.11 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cd frontend && npm ci && cd ..
```

### 1. Run the tests

From the repo root:

```
pytest                             # Python tests (UT-1 to UT-3, data checks)
cd frontend && npm test            # web app tests (FR-1 to FR-5, FT-1 to FT-3)
```

Neither needs API keys: tests that would call Claude use stand-ins.

### 2. Run the web app

```
cd frontend
npm run dev
```

Open http://127.0.0.1:5173/music-therapy-tool/ and choose **Continue in demo mode (no Spotify)**. The song catalog ships with the repo (`frontend/public/catalog.json`), so the questionnaire and playlist generation work with no keys. To log in with Spotify, see [Running your own copy](#spotify-login-is-limited-to-allowlisted-accounts) above.

### 3. Optional: live lyrics and the Claude playlist check

The web app gets live lyric scores and Claude's playlist check (FR-3) from a small Python service. Your API keys stay in that service and never reach the browser.

```
cp .env.example .env               # then fill in GENIUS_ACCESS_TOKEN and ANTHROPIC_API_KEY
PYTHONPATH=src python3 -m tmr.lyrics_api
```

Leave it running next to `npm run dev`. When the app runs on `127.0.0.1`, it finds the service on port 8787 by itself. The service also stores each session and its playlist items in `pilot.db` (FT-1; gitignored, path set by `MUISO_PILOT_DB`). It only writes and deletes them: deleting a session or all your data in the app removes it there too, and nothing reads sessions back out. You need your own [Anthropic API key](https://console.anthropic.com) and [Genius token](https://genius.com/api-clients). Without the service, or without a key, the app still builds playlists from audio features and the catalog's stored lyric scores; it just skips the live Claude check.

**The live site works the same way.** GitHub Pages only serves static files, so the public demo doesn't run the lyrics service and doesn't make Claude calls. The playlists it shows are not checked by Claude. The API key is never put into the site or into GitHub, because anything built into a static site can be read by anyone who opens it.

### 4. Optional: rebuild the song catalog

The catalog in `frontend/public/catalog.json` is already built. To rebuild it:

1. Fill in `.env` (see the comments in `.env.example` for which keys each step uses).
2. Put the MuSe CSV in `data/raw/`, or set `KAGGLE_USERNAME` / `KAGGLE_KEY` and `pip install kaggle` so the notebook downloads it.
3. Run `jupyter lab notebooks/01_build_catalog.ipynb`, then *Run All*. Start with a small `N_SAMPLE`; the notebook's first cell explains each step.

The notebook calls functions in `src/tmr/`; the logic lives in those modules, not in the notebook.

## Contributors

DSC 200 (Data Science Programming), Fall 2026.

| Name | Role in the M2 spec |
|---|---|
| Dyuthi Vijay | Data models, system architecture diagrams |
| Tanvi Vidyala | Introduction, requirements, design |
| Mena Song-Lew | Data models, system architecture diagrams |
| Noreen Ibrar | Code, test cases |

