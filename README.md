# Muiso
Muiso takes a user's mood, stress level and goal (such as winding down or focusing) from a short questionnaire and builds a Spotify playlist scored on calming lyrics, tempo (BPM) and genre. Following the iso principle from music therapy (hence our name, Mu**iso**!), the playlist starts where the user is and gradually moves toward their goal, with an explanation for each song. It is meant for students and anyone who uses music to manage stress, anxiety or sleep, and music therapists can use it as a starting point for session playlists.

Live app: https://tanvividyala.github.io/music-therapy-tool/

### Spotify login is limited to allowlisted accounts

The app's Spotify integration runs in Spotify's **Development Mode**. In Development Mode, only Spotify accounts that the app owner has added under **User Management** in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) can use the Spotify Web API. Spotify also caps how many accounts can be added. Anyone else can still log in, but Spotify then rejects the app's requests. The error looks like:

> Spotify API 403 on /me: Check settings on developer.spotify.com/dashboard, the user may not be registered.

- **To get access:** ask the app owner to add the email of your Spotify account under the app's Settings → User Management. Then log out of Muiso (or clear the site's data) and log in again.
- **Without access:** choose **Continue in demo mode (no Spotify)** on the login screen. The questionnaire, crisis safeguard and playlist generation all work. Saving to Spotify (FR-5) and pre-filling genres and artists from Spotify do not.
- **Testing:** FT-3 (Save to Spotify) and the Spotify steps of FT-1 need an allowlisted account.
- **Running your own copy:** register your own app in the dashboard. Add your deployed URL (for local dev, `http://127.0.0.1:5173/music-therapy-tool/`) as a redirect URI, add yourself under User Management, and set `VITE_SPOTIFY_CLIENT_ID` in `frontend/.env.local`.

To open the app to the public, Spotify has to approve **extended quota mode**, which it currently grants only to registered organizations. Sharing one Spotify account, or routing other users' requests through one account's token, would break Spotify's terms, so the app does neither.

## Project structure

```
music-therapy-tool/
├── frontend/                  Web app (React + Vite), deployed to GitHub Pages
│   ├── index.html             Page shell, including the GetSongBPM credit link
│   ├── public/catalog.json    Song catalog exported by the notebook (no lyric text)
│   └── src/
│       ├── App.jsx            Screen flow: login → disclaimer → questionnaire → playlist → session → debrief → pilot results
│       ├── screens/           One file per screen (questionnaire, playlist, guided session, crisis, debrief and pilot results)
│       ├── components/        Mood grid, mood ribbon and wellbeing sliders
│       ├── logic/             JavaScript ports of the Python logic: the learned mood model, scoring,
│       │                      playlist ordering, distress check, and catalog loading
│       ├── spotify.js         Spotify login (PKCE) and saving playlists
│       ├── storage.js         Answers and mood ratings, kept per user on their device
│       └── config.js          Mirrors src/tmr/config.py (routes, distress rule, Spotify scopes)
├── notebooks/
│   └── 01_build_catalog.ipynb Data pipeline: MuSe → audio features (ReccoBeats) → lyrics (Genius)
│                              → lyric emotion scores and Claude's reading → learned mood model
│                              → catalog.db and catalog.json
├── src/tmr/                   Python core (tmr = Therapeutic Music Recommender)
│   ├── config.py              Session lengths, mood routes, distress rule, per-goal BPM ranges
│   ├── questionnaire.py       Distress check for the crisis safeguard
│   ├── mood_model.py          Learned mood model (valence, arousal) for any song; mirrored in the browser
│   ├── lyrics.py              Lyric fetching, cleaning and emotion-classifier scores
│   ├── llm_lyrics.py          Claude reads lyrics and rates their mood (needs ANTHROPIC_API_KEY)
│   ├── lyrics_api.py          Local service that scores lyrics live for the web app
│   ├── scoring.py             Calm score from arousal, tempo and lyrics
│   ├── planner.py             Orders songs from the listener's mood toward their goal
│   ├── catalog.py             catalog.db schema (songs table)
│   ├── pilot.py               pilot.db schema (sessions, playlist items)
│   └── spotify_client.py      Spotify client stubs (the working version is in frontend/)
├── tests/                     Unit tests (UT-1 to UT-3, mood model, lyric scoring, database schemas)
├── data/                      Datasets and API caches (gitignored; not stored in the repo)
├── models/                    Saved learned mood model (built by the notebook; not committed)
├── model_explanation.md       How songs are scored for mood, with the research behind it
├── claude.md                  Project spec: requirements, routes, data models and test cases
├── requirements.txt           Python dependencies
└── .env.example               Template for API keys (copy to .env, which is gitignored)
```

## Running it

**Tests**
```
pip install -r requirements.txt
pytest
cd frontend && npm install && npm test
```

**Web app (local)**
```
cd frontend
npm run dev
```

**Data pipeline**: copy `.env.example` to `.env`, add your keys, put the MuSe CSV in `data/`, then run `notebooks/01_build_catalog.ipynb`. See the notebook's first cell for details.

## Contributors

DSC 200 (Data Science Programming), Fall 2026.

| Name | Role in the M2 spec |
|---|---|
| Dyuthi Vijay | Data models, system architecture diagrams |
| Tanvi Vidyala | Introduction, requirements, design |
| Mena Song-Lew | Data models, system architecture diagrams |
| Noreen Ibrar | Code, test cases |

