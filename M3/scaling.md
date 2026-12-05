# Scaling (M3)

How Muiso's main steps grow with the number of songs, measured with
[`frontend/scripts/benchmark.mjs`](../frontend/scripts/benchmark.mjs).

```
cd frontend && npm ci && node scripts/benchmark.mjs
```

## Result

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

## Method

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

## How each cost grows

- **Request time** grows roughly linearly, a little faster than the song count:
  scoring is one pass over the songs, O(n), and ordering sorts them, O(n log n).
- **Download and memory** grow linearly (about 110 bytes gzipped and 700 bytes
  of heap per song), because the whole catalog ships to the browser as one file.
  They are the first limit we would hit: above about 100,000 songs the download
  is too large for a phone.
- **Per-user storage** does not grow with the catalog. Saved sessions are kept
  on the device per Spotify user.

## Bug found by measuring

The planner (`frontend/src/logic/planner.js`) found its best and nearest songs
with `Math.min(...list)` and `Math.max(...list)`, which pass every value as a
function argument. At about 130,000 songs this crashed with
`RangeError: Maximum call stack size exceeded`. They are now simple loops
(`minOf` / `maxOf`). `frontend/src/logic/planner-scale.test.js` orders 200,000
songs in CI so the crash cannot come back. Before the fix that test fails with
the same error.

## Not measured

The offline catalog pipeline (`notebooks/01_build_catalog.ipynb`) was not
timed here. Its run time is set by the outside APIs' rate limits (Genius,
ReccoBeats, GetSongBPM, Claude) rather than by our code, and grows linearly with
the number of songs. All API results are cached, so a rerun only pays for new
songs.
