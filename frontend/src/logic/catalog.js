// Song catalog for the playlist builder.
// Loads public/catalog.json, exported by notebooks/01_build_catalog.ipynb (MuSe songs
// with ReccoBeats audio features and Genius lyric scores; no lyric text). Falls back
// to the hand-made MOCK_CATALOG if the file is missing (e.g. in unit tests).
//
// Each exported song carries mood = [valence, arousal] from the learned model
// (src/tmr/mood_model.py, out-of-fold), and meta.mood_model holds that model's
// coefficients so the user's own Spotify songs are scored the same way (mood.js).
import { MOCK_CATALOG } from './mockCatalog.js'

let cached = null

export async function loadCatalog() {
  if (cached) return cached
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}catalog.json`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    cached = { source: 'catalog', songs: data.songs.map(withMood), meta: data.meta || null }
  } catch {
    cached = { source: 'sample', songs: MOCK_CATALOG, meta: null }
  }
  return cached
}

/** Copy a song's mood estimate onto the fields the planner reads. Never modifies the input. */
export function withMood(song) {
  if (!Array.isArray(song.mood)) return song
  const [valence, arousal] = song.mood
  return { ...song, valence, arousal, est_arousal: arousal }
}
