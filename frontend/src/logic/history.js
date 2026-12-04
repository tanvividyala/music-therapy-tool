// Past sessions ("History"): turn a saved session back into something the
// playlist and guided-session screens can show. NFR-2: everything here lives
// only in this browser, under the signed-in user's account (storage.js).
import { ROUTES } from '../config.js'
import { stage as stageAt } from './planner.js'

// Track fields kept with each saved playlist item so an old run can be shown
// again without rebuilding it. No lyric text (spec section 5).
const KEEP = ['title', 'artist', 'genre', 'bpm', 'duration_min', 'valence', 'arousal', 'stage', 'spotify_id', 'image', 'mood_tags', 'source', 'instrumental']

/** The display fields of a playlist track, for storing with the session. */
export function snapshot(track) {
  const out = {}
  for (const k of KEEP) if (track[k] != null) out[k] = track[k]
  return out
}

/**
 * A saved session as a playlist result ({ playlist, start, goal, goalName, savedAt }).
 * Sessions saved before track details were kept fall back to the catalog by
 * song_id; songs found in neither show as "Unknown track". Returns null for
 * sessions with no playlist (e.g. the user stopped at the crisis screen).
 */
export function resultFromSession(session, catalogSongs = []) {
  const items = [...(session.items || [])].sort((a, b) => a.position - b.position)
  if (!items.length) return null
  const byId = new Map(catalogSongs.map((s) => [s.song_id, s]))
  const playlist = items.map((it, i) => {
    const known = it.track || byId.get(it.song_id) || {}
    return {
      title: 'Unknown track', artist: 'unknown artist', bpm: 0, duration_min: 0, valence: 0, arousal: 0,
      ...known,
      song_id: it.song_id,
      stage: known.stage || stageAt(i, items.length),
      explanation: it.explanation,
    }
  })
  return {
    playlist,
    start: [session.pre_valence, session.pre_arousal],
    goal: ROUTES[session.goal]?.end || [session.pre_valence, session.pre_arousal],
    goalName: session.goal,
    savedAt: session.created_at,
    sessionId: session.session_id,
  }
}

/** Sessions newest first, with the numbers the History list shows. */
export function historyRows(sessions) {
  return [...sessions]
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map((s) => ({
      session: s,
      tracks: (s.items || []).length,
      minutes: (s.items || []).reduce((m, it) => m + (it.track?.duration_min || 0), 0),
      artists: [...new Set((s.items || []).map((it) => it.track?.artist).filter(Boolean))].slice(0, 3),
    }))
}
