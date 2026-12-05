// FT-1 postcondition: each session and its playlist items go to pilot.db,
// through the local Python service (POST /sessions in src/tmr/lyrics_api.py).
// Only the pilot.db columns are sent: no track titles, no account ID (the
// session_id is a random UUID). The service only writes and deletes; nothing
// reads sessions back (NFR-2). If the service isn't running (e.g. the live
// site), the session stays in this browser only, as before.
import { LYRICS_API_URL } from '../config.js'

const SESSION_COLUMNS = ['session_id', 'crisis_shown', 'pre_valence', 'pre_arousal', 'pre_stress', 'goal']
// Spec: consent, condition and post_* are left over from the removed pilot and always NULL.
const UNUSED_COLUMNS = ['consent', 'condition', 'post_valence', 'post_arousal', 'post_stress']

/** The record pilot.db stores, from the app's session (storage.js shape). */
export function pilotRecord(session) {
  const out = {}
  for (const k of SESSION_COLUMNS) out[k] = session[k] ?? null
  for (const k of UNUSED_COLUMNS) out[k] = null
  out.crisis_shown = Boolean(session.crisis_shown)
  out.items = (session.items || []).map(({ position, song_id, explanation }) => ({ position, song_id, explanation }))
  return out
}

async function send(path, opts) {
  if (!LYRICS_API_URL) return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5000)
  try {
    const res = await fetch(`${LYRICS_API_URL}${path}`, { ...opts, signal: ctrl.signal })
    return res.ok
  } catch {
    return false // service not running: the browser copy is the only copy
  } finally {
    clearTimeout(timer)
  }
}

/** Store a session in pilot.db. Resolves true if stored; never throws. */
export const savePilotSession = (session) => send('/sessions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(pilotRecord(session)),
})

/** Remove a session from pilot.db. Resolves true if the service answered; never throws. */
export const deletePilotSession = (sessionId) => send(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
