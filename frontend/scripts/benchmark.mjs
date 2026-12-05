// Scaling benchmark (M3, NFR-1): how playlist requests, the catalog download
// and browser memory grow with the number of songs.
//
//   cd frontend && node scripts/benchmark.mjs              # 1,219 / 10k / 100k / 1M songs
//   cd frontend && node scripts/benchmark.mjs 1219 50000   # chosen sizes
//
// Each size runs in its own process (vite-node, so the app's modules load
// exactly as in the browser build). Larger pools are copies of the real
// catalog (public/catalog.json) with small mood noise and new ids. A request
// is one generatePlaylist() call, the same function the app calls on submit,
// with no Spotify history and no outside services (guest mode), cycling
// through every goal and the 30, 45 and 60 minute lengths.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const DEFAULT_SIZES = [1219, 10000, 100000, 1000000]

/** The real catalog, enlarged to n songs: copies with small mood noise. */
export function enlarge(catalog, n, seed = 1) {
  let x = seed
  const rand = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
  const clamp = (v) => Math.max(-1, Math.min(1, v))
  const base = catalog.songs
  const songs = []
  for (let i = 0; i < n; i++) {
    const s = base[i % base.length]
    if (i < base.length) { songs.push(s); continue }
    const mood = Array.isArray(s.mood) ? s.mood.map((v) => clamp(v + (rand() - 0.5) * 0.1)) : s.mood
    songs.push({ ...s, song_id: `${s.song_id}-${i}`, spotify_id: `${s.spotify_id}-${i}`, mood })
  }
  return { ...catalog, songs }
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]

async function runOne(n) {
  const catalog = JSON.parse(readFileSync(path.join(root, 'public/catalog.json'), 'utf8'))
  const big = enlarge(catalog, n)
  const body = JSON.stringify(big)
  const gzipMB = gzipSync(body).length / 1e6
  globalThis.fetch = async () => ({ ok: true, json: async () => JSON.parse(body) })

  const { ROUTES } = await import('../src/config.js')
  const { loadCatalog } = await import('../src/logic/catalog.js')
  const { generatePlaylist } = await import('../src/logic/api.js')

  global.gc?.()
  const before = process.memoryUsage().heapUsed
  const loaded = await loadCatalog()
  global.gc?.()
  const memMB = (process.memoryUsage().heapUsed - before) / 1e6
  if (loaded.songs.length !== n) throw new Error(`loaded ${loaded.songs.length} songs, expected ${n}`)

  const goals = Object.keys(ROUTES)
  const lengths = [30, 45, 60]
  const combos = goals.flatMap((goal) => lengths.map((length) => ({ goal, length })))
  const reps = n <= 10000 ? 10 : n <= 100000 ? 2 : 1
  const answers = ({ goal, length }) => ({ mood: ROUTES[goal].start, goal, length, genres: [], texture: { lyrics: '', loudness: '', familiarity: '' } })

  await generatePlaylist(answers(combos[0]), { rand: Math.random }) // warm-up, not timed
  const times = []
  let empty = 0
  for (let r = 0; r < reps; r++) {
    for (const c of combos) {
      const t = performance.now()
      const res = await generatePlaylist(answers(c), { rand: Math.random })
      times.push(performance.now() - t)
      if (!res.playlist.length) empty++
    }
  }
  times.sort((a, b) => a - b)
  return { songs: n, requests: times.length, p50_ms: pct(times, 0.5), p95_ms: pct(times, 0.95), max_ms: times.at(-1), gzip_mb: gzipMB, memory_mb: memMB, empty_playlists: empty }
}

if (process.env.BENCH_N) {
  const out = await runOne(Number(process.env.BENCH_N))
  console.log('RESULT ' + JSON.stringify(out))
} else {
  const sizes = process.argv.slice(2).map(Number).filter(Boolean)
  const rows = []
  for (const n of sizes.length ? sizes : DEFAULT_SIZES) {
    const out = execFileSync(process.execPath, ['--expose-gc', '--max-old-space-size=8192', path.join(root, 'node_modules/vite-node/vite-node.mjs'), path.join(here, 'benchmark.mjs')], {
      cwd: root, env: { ...process.env, BENCH_N: String(n) }, encoding: 'utf8', maxBuffer: 1e8,
    })
    const row = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7))
    rows.push(row)
    console.log(`${row.songs.toLocaleString().padStart(9)} songs  p50 ${row.p50_ms.toFixed(1)} ms  p95 ${row.p95_ms.toFixed(1)} ms  max ${row.max_ms.toFixed(1)} ms  (${row.requests} requests)  download ${row.gzip_mb.toFixed(2)} MB gz  memory ${row.memory_mb.toFixed(0)} MB  empty ${row.empty_playlists}`)
  }
  console.log(JSON.stringify(rows, null, 2))
}
