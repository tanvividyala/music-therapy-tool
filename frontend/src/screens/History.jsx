// History: the user's past sessions, newest first. Each one reopens in the
// playlist screen (track list, mood path, guided session, Save to Spotify).
// NFR-2: read only from this browser's storage for the signed-in user.
import { useState } from 'react'
import { moodColor, useAura, RESTING, RESTING_GOAL } from '../aura.js'
import { ROUTES } from '../config.js'
import { historyRows } from '../logic/history.js'
import { describeMood } from '../logic/questionnaire.js'
import { fmtMin } from './Playlist.jsx'

const when = (iso) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'Unknown date'
  return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export default function History({ load, onOpen, onDelete, onNew }) {
  const [sessions, setSessions] = useState(load)
  useAura(RESTING, RESTING_GOAL)
  const rows = historyRows(sessions)

  function remove(s) {
    if (!window.confirm(`Delete your ${s.goal} session from ${when(s.created_at)}?`)) return
    onDelete(s.session_id)
    setSessions(load())
  }

  return (
    <section className="history">
      <div className="history-head">
        <h2>Your past sessions</h2>
        <p className="muted">Saved only on this device. Open one to see its tracks, play it again, or save it to Spotify.</p>
      </div>

      {rows.length === 0 && (
        <div className="history-empty">
          <p>No sessions yet.</p>
          <button type="button" className="btn btn-primary" onClick={onNew}>Start a session</button>
        </div>
      )}

      <ol className="history-list">
        {rows.map(({ session: s, tracks, minutes, artists }) => {
          const start = [s.pre_valence, s.pre_arousal]
          const end = ROUTES[s.goal]?.end
          return (
            <li key={s.session_id} className="history-item">
              <span className="history-swatch" aria-hidden="true">
                <span style={{ background: moodColor(start) }} />
                {end && <span style={{ background: moodColor(end) }} />}
              </span>
              <div className="history-main">
                <p className="history-title">
                  <strong>{s.goal}</strong> <span className="muted">{when(s.created_at)}</span>
                </p>
                <p className="muted">
                  Started {describeMood(start)}, stress {s.pre_stress}/10.{' '}
                  {tracks > 0
                    ? <span className="num">{tracks} tracks{minutes > 0 ? `, ${fmtMin(minutes)}` : ''}.</span>
                    : 'Stopped at the support screen; no playlist was made.'}
                </p>
                {artists.length > 0 && <p className="muted history-artists">{artists.join(', ')}{tracks > artists.length ? ' and more' : ''}</p>}
              </div>
              <div className="actions">
                {tracks > 0 && (
                  <button type="button" className="btn btn-secondary" onClick={() => onOpen(s)} aria-label={`Open ${s.goal} session from ${when(s.created_at)}`}>
                    Open
                  </button>
                )}
                <button type="button" className="btn btn-quiet" onClick={() => remove(s)} aria-label={`Delete ${s.goal} session from ${when(s.created_at)}`}>
                  Delete
                </button>
              </div>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
