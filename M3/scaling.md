# Scaling

At today's size (1,219 songs) Muiso is far inside its budget: 95% of playlist requests finish in 5.3 ms, against NFR-1's 60 s. If the dataset grew, the first things to break would be the browser download and memory, then the offline pipeline's run time. Request time would be last.

## How Each Cost Grows with the Number of Songs

| **Songs** | **Request time, 95th pct** | **Catalog download (gzipped)** | **Browser memory** | **Pipeline first run\*** | **Claude cost\*** |
| --- | --- | --- | --- | --- | --- |
| 1,219 (today) | 5.3 ms | 0.11 MB | 1 MB | \~35 min | \$0.25 |
| 10,000 | 27 ms | 1.1 MB | 7 MB | \~5 h | \~\$2 |
| 100,000 (≈ full MuSe) | 0.22 s | 11 MB | 70 MB | \~2 days | \~\$20 |
| 1,000,000 | 2.9 s | 114 MB | 705 MB | \~20 days | \~\$200 |

- The first three cost columns were measured on enlarged copies of the catalog. The two pipeline columns are linear estimates from today's run: about 35 minutes for the first run, about 5 minutes for cached reruns, and about \$0.0003 per lyric for Claude.
- **Time per request** grows a little faster than the song count. Scoring is one pass over the songs, O(n), and ordering sorts them, O(n log n). Even 1M songs stays 20× inside the budget.
- **Download and memory** grow linearly, about 110 bytes per song gzipped, because the whole catalog is shipped to the browser as one file.
- **Pipeline time and cost** grow linearly with songs, because every song needs Genius, ReccoBeats, GetSongBPM. All results are cached, so only new songs cost anything on a rerun.
- **Per-user storage does not grow with the catalog.** A saved session is 2.3 KB, so about 2,100 sessions fit in a browser's 5 MB local storage.

At the same lyric rate, the full 90k MuSe set would cost about \$18. Every API result (Genius, ReccoBeats, GetSongBPM) is cached, so a re-run costs nothing. We did not time the pipeline because its run time is set by external API rate limits rather than our code.

## What We Would Change to Scale Up

| **Dataset size** | **What breaks** | **What we would change** |
| --- | --- | --- |
| Up to \~100k songs | Nothing yet. An 11 MB download and 70 MB of memory are workable but heavy on phones | Run the pipeline in batches as a background job, within each API's rate limit |
| Over \~100k songs | One catalog file is too big for a phone to download and hold | Move the catalog into `catalog.db` behind a small API that returns only the few thousand songs near the user's mood route. The browser would order only those |
| \~1M songs | Request time rises toward seconds, and a first pipeline run would take weeks | Index songs by mood region so a request reads only nearby songs, and add new songs incrementally instead of rebuilding |

The measurement also found and fixed a real scaling bug. The browser planner crashed with "Maximum call stack size exceeded" at about 130,000 songs, because it passed the whole song list as arguments to a min/max function. A simple loop fixed it, and all frontend tests still pass.

**Users are limited by Spotify, not by data.** Spotify features (login, personalization, saving playlists) work only for accounts allowlisted in Spotify's Development Mode. Opening them to everyone needs Spotify's extended quota, which is granted only to registered organizations. Anyone can still use the full questionnaire and playlist builder through guest (demo) mode. And the user would need Spotify Premium to access Muiso.

**Method.** Each request was timed as scoring every candidate song, then ordering a playlist with the app's settings. Runs cycled through all five goals and the 30, 45 and 60 minute lengths. Larger pools are copies of the real catalog with small mood noise. Everything ran in Node 22 on a Linux VM.

---

## Reproducing the measurements

The request time, download and memory columns above come from
[`frontend/scripts/benchmark.mjs`](../frontend/scripts/benchmark.mjs):

```
cd frontend && npm ci && node scripts/benchmark.mjs
```

- **Request time** is one call to `generatePlaylist()`, the function the app runs when the questionnaire is submitted, in guest mode (no Spotify history, no lyrics service, no Claude check). Requests timed per size: 150 at 1,219 and 10,000 songs, 30 at 100,000 and 15 at 1,000,000. Medians were 3.0 ms, 18.6 ms, 169 ms and 1.97 s.
- **Download** is the gzipped size of the catalog JSON the browser fetches. **Memory** is the JavaScript heap growth after the catalog is loaded.
- Each size runs in its own process so the catalog cache starts empty. Every request returned a non-empty playlist.
- Measured on 2026-12-04, Node 22, Linux VM. Times vary by machine.
- The crash fix is in `frontend/src/logic/planner.js` (`minOf` / `maxOf`). `frontend/src/logic/planner-scale.test.js` orders 200,000 songs in CI so the crash cannot come back; before the fix that test fails with the same error.
