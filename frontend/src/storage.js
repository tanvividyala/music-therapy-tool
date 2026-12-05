// NFR-2: questionnaire answers and mood ratings are stored in this browser,
// keyed to the signed-in user's account, and never sent to Spotify or any third
// party. Sessions are also copied to pilot.db (sessions, playlist_items) through
// Muiso's own Python service when it is running (logic/pilot.js), under a random
// session_id only; deleting here deletes there too.
import { deletePilotSession, savePilotSession } from './logic/pilot.js'

const key = (userId, name) => `muiso.user.${userId}.${name}`

function read(userId, name, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key(userId, name))) ?? fallback
  } catch {
    return fallback
  }
}
function write(userId, name, value) {
  localStorage.setItem(key(userId, name), JSON.stringify(value))
}

// NFR-3 disclaimer acknowledgement
export const hasAcknowledged = (u) => read(u, 'disclaimerAck', false)
export const acknowledge = (u) => write(u, 'disclaimerAck', true)

// sessions table: { session_id, crisis_shown, pre_valence, pre_arousal,
//   pre_stress, goal, post_valence, post_arousal, post_stress,
//   created_at, items: [{ position, song_id, explanation }] }
export const getSessions = (u) => read(u, 'sessions', [])

export function saveSession(u, session) {
  const all = getSessions(u).filter((s) => s.session_id !== session.session_id)
  write(u, 'sessions', [...all, session])
  savePilotSession(session) // FT-1: also into pilot.db (best effort)
}

export function deleteSession(u, sessionId) {
  write(u, 'sessions', getSessions(u).filter((s) => s.session_id !== sessionId))
  deletePilotSession(sessionId)
}

export function updateSession(u, sessionId, patch) {
  write(u, 'sessions', getSessions(u).map((s) => (s.session_id === sessionId ? { ...s, ...patch } : s)))
}

// Mood feedback: per song, how far to move its estimated [valence, arousal]
// next time, from the user's "felt calmer / more intense / sadder / brighter"
// buttons in the session. Stored like the answers above: this device only.
export const NUDGE_STEP = 0.15
export const NUDGE_MAX = 0.6
export const getNudges = (u) => read(u, 'moodNudges', {})

/** axis 0 = valence, 1 = arousal; dir = +1 or -1. Returns the song's new offset. */
export function nudgeSong(u, songId, axis, dir) {
  const all = getNudges(u)
  const cur = all[songId] || [0, 0]
  const next = [...cur]
  next[axis] = Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, Math.round((cur[axis] + dir * NUDGE_STEP) * 100) / 100))
  write(u, 'moodNudges', { ...all, [songId]: next })
  return next
}

export function clearUserData(u) {
  getSessions(u).forEach((s) => deletePilotSession(s.session_id))
  Object.keys(localStorage).filter((k) => k.startsWith(`muiso.user.${u}.`)).forEach((k) => localStorage.removeItem(k))
}
