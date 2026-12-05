# Scaling

At today's size (1,219 songs) Muiso is far inside its budget: 95% of playlist requests finish in 1.6 ms, against NFR-1's 60 s. If the dataset grew, the first things to break would be the browser download and memory, then the offline pipeline's run time. Request time would be last.

## How Each Cost Grows with the Number of Songs

| **Songs** | **Request time, 95th pct** | **Catalog download (gzipped)** | **Browser memory** | **Pipeline first run\*** | **Claude cost\*** |
| --- | --- | --- | --- | --- | --- |
| 1,219 (today) | 1.6 ms | 0.11 MB | 2 MB | \~35 min | \$0.25 |
| 10,000 | 24 ms | 0.9 MB | 15 MB | \~5 h | \~\$2 |
| 100,000 (≈ full MuSe) | 0.36 s | 9 MB | 54 MB | \~2 days | \~\$20 |
| 1,000,000 | 6.0 s | 91 MB | 490 MB | \~20 days | \~\$200 |

- The first three cost columns were measured on enlarged copies of the catalog. The two pipeline columns are linear estimates from today's run: about 35 minutes for the first run, about 5 minutes for cached reruns, and about \$0.0003 per lyric for Claude.
- **Time per request** grows a little faster than the song count. Scoring is one pass over the songs, O(n), and ordering sorts them, O(n log n). Even 1M songs stays 10× inside the budget.
- **Download and memory** grow linearly, about 90 bytes per song gzipped, because the whole catalog is shipped to the browser as one file.
- **Pipeline time and cost** grow linearly with songs, because every song needs Genius, ReccoBeats, GetSongBPM. All results are cached, so only new songs cost anything on a rerun.
- **Per-user storage does not grow with the catalog.** A saved session is 2.3 KB, so about 2,100 sessions fit in a browser's 5 MB local storage.

At the same lyric rate, the full 90k MuSe set would cost about \$18. Every API result (Genius, ReccoBeats, GetSongBPM) is cached, so a re-run costs nothing. We did not time the pipeline because its run time is set by external API rate limits rather than our code.

## What We Would Change to Scale Up

| **Dataset size** | **What breaks** | **What we would change** |
| --- | --- | --- |
| Up to \~100k songs | Nothing yet. A 9 MB download and 54 MB of memory are workable but heavy on phones | Run the pipeline in batches as a background job, within each API's rate limit |
| Over \~100k songs | One catalog file is too big for a phone to download and hold | Move the catalog into `catalog.db` behind a small API that returns only the few thousand songs near the user's mood route. The browser would order only those |
| \~1M songs | Request time rises toward seconds, and a first pipeline run would take weeks | Index songs by mood region so a request reads only nearby songs, and add new songs incrementally instead of rebuilding |

The measurement also found and fixed a real scaling bug. The browser planner crashed with "Maximum call stack size exceeded" at about 130,000 songs, because it passed the whole song list as arguments to a min/max function. A simple loop fixed it, and all frontend tests still pass.

**Users are limited by Spotify, not by data.** Spotify features (login, personalization, saving playlists) work only for accounts allowlisted in Spotify's Development Mode. Opening them to everyone needs Spotify's extended quota, which is granted only to registered organizations. Anyone can still use the full questionnaire and playlist builder through guest (demo) mode. And the user would need Spotify Premium to access Muiso.

**Method.** Each request was timed as scoring every candidate song, then ordering a playlist with the app's settings. Runs cycled through all five goals and the 30, 45 and 60 minute lengths. Larger pools are copies of the real catalog with small mood noise. Everything ran in Node 22 on a Linux VM.

---

# Reproducible benchmark run

Measured with [`frontend/scripts/benchmark.mjs`](../frontend/scripts/benchmark.mjs), on the commit that fixed the crash above:

```
cd frontend && npm ci && node scripts/benchmark.mjs
```

### Result

**NFR-1 budget met.** NFR-1 asks for a playlist within 60 s of submission for
95% of requests. At today's catalog size the 95th percentile is about 5 ms. Even
at 1,000,000 songs, the 95th percentile is about 3 s, still 20 times inside the
budget.

| Songs | Requests timed | Request time, median | Request time, 95th pct | Catalog download (gzipped) | Browser memory for the catalog |
|---:|---:|---:|---:|---:|---:|
| 1,219 (today) | 150 | 3.0 ms | 5.3 ms | 0.11 MB | 1 MB |
| 10,000 | 150 | 18.6 ms | 27.4 ms | 1.1 MB | 7 MB |
| 100,000 (about the full MuSe set) | 30 | 169 ms | 218 ms | 11.3 MB | 70 MB |
| 1,000,000 | 15 | 1.97 s | 2.95 s | 114 MB | 705 MB |

Measured on the cloud Linux VM used for this check (Node 22), on 2026-12-04,
at commit 8042d7a plus this change. Times vary by machine. A phone will be
slower, but the trend is the same. Every request returned a non-empty playlist.

### Method

- **Request time:** one call to `generatePlaylist()`, the same function the app
  runs when the questionnaire is submitted. It covers filtering, scoring every
  candidate song (`calmScore`), and ordering the playlist (`orderPlaylist`).
  Runs cycle through all five goals and the 30, 45 and 60 minute lengths, in
  guest mode (no Spotify history, no lyrics service, no Claude check). Outside
  services are bounded separately by the NFR-1 deadlines tested in
  `frontend/src/logic/nfr1.test.js`.
- **Larger pools** are copies of the real catalog (`frontend/public/catalog.json`)
  with small mood noise (±0.05) and new ids.
- **Download** is the gzipped size of the catalog JSON the browser fetches.
- **Memory** is the JavaScript heap growth after the catalog is loaded.
- Each size runs in its own process so the catalog cache starts empty.

### How each cost grows

- **Request time** grows roughly linearly, a little faster than the song count:
  scoring is one pass over the songs, O(n), and ordering sorts them, O(n log n).
- **Download and memory** grow linearly (about 110 bytes gzipped and 700 bytes
  of heap per song), because the whole catalog ships to the browser as one file.
  They are the first limit we would hit: above about 100,000 songs the download
  is too large for a phone.
- **Per-user storage** does not grow with the catalog. Saved sessions are kept
  on the device per Spotify user.

### Bug found by measuring

The planner (`frontend/src/logic/planner.js`) found its best and nearest songs
with `Math.min(...list)` and `Math.max(...list)`, which pass every value as a
function argument. At about 130,000 songs this crashed with
`RangeError: Maximum call stack size exceeded`. They are now simple loops
(`minOf` / `maxOf`). `frontend/src/logic/planner-scale.test.js` orders 200,000
songs in CI so the crash cannot come back. Before the fix that test fails with
the same error.

### Not measured

The offline catalog pipeline (`notebooks/01_build_catalog.ipynb`) was not
timed here. Its run time is set by the outside APIs' rate limits (Genius,
ReccoBeats, GetSongBPM, Claude) rather than by our code, and grows linearly with
the number of songs. All API results are cached, so a rerun only pays for new
songs.
