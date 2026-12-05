// FR-3: live lyric scores and the playlist check, from the local Python
// service (src/tmr/lyrics_api.py). The browser sends Spotify ID, title and
// artist (plus, for the check, each song's stage, mood point and audio
// features) and gets back scores, never lyric text. If the service isn't
// running, callers get {} and keep audio-only scores / an unchecked playlist.
import { LYRICS_API_URL } from '../config.js'

async function post(path, body, key, timeoutMs) {
  if (!LYRICS_API_URL) return {}
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${LYRICS_API_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) return {}
    return (await res.json())[key] || {}
  } catch {
    return {} // offline or slow
  } finally {
    clearTimeout(timer)
  }
}

/** Genius lyrics scored by the emotion classifier: { spotify_id: scores }. */
export async function fetchLyricScores(songs, { timeoutMs = 45000 } = {}) {
  if (songs.length === 0) return {}
  const tracks = songs.map(({ spotify_id, title, artist }) => ({ spotify_id, title, artist }))
  return post('/lyric-scores', { tracks }, 'scores', timeoutMs)
}

/**
 * One Claude call over the finished playlist: { spotify_id: { fits, reason,
 * mood_tags, lyric_theme, flags } }. goal = { name, start, end } (text labels).
 */
export async function verifyPlaylist(goal, songs, { timeoutMs = 20000 } = {}) {
  if (songs.length === 0) return {}
  const tracks = songs.map(({ spotify_id, title, artist, stage, valence, arousal, bpm, features }) => ({
    spotify_id, title, artist, stage, mood: [valence, arousal], audio: { ...features, bpm },
  }))
  return post('/verify-playlist', { goal, tracks }, 'verdicts', timeoutMs)
}
