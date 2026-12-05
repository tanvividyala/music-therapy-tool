// FR-4: guided session. Plays in the browser (Spotify embed when the track is
// resolved, otherwise a simulated timer) and shows stage label, commentary
// and a visual for each track. Every track change updates all three.
// The aura drifts to each track's mood colour.
import { useCallback, useEffect, useState } from 'react'
import MoodGrid from '../components/MoodGrid.jsx'
import MoodRibbon from '../components/MoodRibbon.jsx'
import { useAura } from '../aura.js'
import MoodTags from '../components/MoodTags.jsx'
import SpotifyPlayer from '../components/SpotifyPlayer.jsx'
import { fmtMin } from './Playlist.jsx'

const COMMENTARY = {
  match: (t) => `Meeting you where you are. “${t.title}” reflects how you feel right now. Let it sit with you; there’s nothing to change yet.`,
  shift: (t) => `Starting to shift. “${t.title}” nudges the mood a little closer to where you want to be. Notice your breathing as it plays.`,
  settle: (t) => `Settling in. “${t.title}” is close to your goal. Let yourself stay here and enjoy it.`,
}

export default function Session({ result, onEnd }) {
  const { playlist, start, goal } = result
  const [i, setI] = useState(0)
  const [elapsed, setElapsed] = useState(0) // seconds, simulated playback
  const [playing, setPlaying] = useState(false)
  const [dir, setDir] = useState('next') // which way the last track change went, for the swap animation
  const track = playlist[i]
  const durSec = track.duration_min * 60
  useAura([track.valence, track.arousal], goal)

  const go = useCallback((n) => {
    setDir(n < i ? 'prev' : 'next')
    setI(n)
    setElapsed(0)
  }, [i])
  // While the session runs, the aura becomes a full-page wash in the current
  // track's mood colour (the same colour as its spot on the grid).
  useEffect(() => {
    const el = document.getElementById('aura')
    if (!el) return
    el.dataset.mode = 'session'
    return () => { delete el.dataset.mode }
  }, [])
  useEffect(() => {
    if (!playing || track.spotify_id) return
    const id = setInterval(() => setElapsed((e) => e + 1), 1000)
    return () => clearInterval(id)
  }, [playing, track.spotify_id])
  // Left / right arrow keys go to the previous / next track. Ignored while
  // typing in a field or with a modifier held (browser shortcuts).
  useEffect(() => {
    const onKey = (e) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const t = e.target
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return
      if (e.key === 'ArrowRight' && i < playlist.length - 1) { e.preventDefault(); go(i + 1) }
      else if (e.key === 'ArrowLeft' && i > 0) { e.preventDefault(); go(i - 1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [i, playlist.length, go])
  useEffect(() => {
    if (elapsed >= durSec && i < playlist.length - 1) go(i + 1)
  }, [elapsed, durSec, i, playlist.length, go])

  return (
    <section className="session">
      <MoodRibbon playlist={playlist} current={i} />
      <div className="session-body">
        <div className="session-now">
          <p className="muted num">Track {i + 1} of {playlist.length}</p>
          {/* Keyed by track so each change replays the enter animation. */}
          <div key={i} className="track-swap" data-dir={dir}>
          <h2 className={`stage-word stage-${track.stage}`} data-testid="stage-label">
            <span className="visually-hidden">Stage: </span>
            {track.stage.toUpperCase()}
          </h2>
          <div className="session-title">
            {track.image && (
              <a href={`https://open.spotify.com/track/${track.spotify_id}`} target="_blank" rel="noreferrer" aria-label={`Open ${track.title} in Spotify`}>
                <img className="session-cover" src={track.image} alt="" width="88" height="88" />
              </a>
            )}
            <h3 className="session-track">
              {track.title} <span className="muted">by {track.artist}</span>
            </h3>
          </div>
          <p className="commentary" data-testid="commentary">
            {COMMENTARY[track.stage](track)}
          </p>
          </div>

          {track.spotify_id ? (
            // Auto-advances when the track ends (Spotify iFrame API).
            <SpotifyPlayer spotifyId={track.spotify_id} title={track.title} onEnded={() => i < playlist.length - 1 && go(i + 1)} />
          ) : (
            <div className="sim-player">
              <p className="muted">Simulated playback (demo mode or track not found on Spotify).</p>
              <div className="sim-row">
                <button type="button" className="btn btn-secondary" onClick={() => setPlaying(!playing)}>
                  {playing ? 'Pause' : 'Play'}
                </button>
                <progress value={elapsed} max={durSec} aria-label="Track progress" />
                <span className="muted num">{fmtMin(elapsed / 60)} / {fmtMin(track.duration_min)}</span>
              </div>
            </div>
          )}

          <div className="actions">
            <button type="button" className="btn btn-secondary" onClick={() => go(i - 1)} disabled={i === 0}>Previous</button>
            <button type="button" className="btn btn-secondary" onClick={() => go(i + 1)} disabled={i === playlist.length - 1}>Next</button>
            <button type="button" className="btn btn-quiet" onClick={onEnd}>End session</button>
          </div>
          <div key={`why-${i}`} className="track-swap" data-dir={dir}>
            <MoodTags tags={track.mood_tags} />
            <p className="muted">{track.explanation}</p>
          </div>
        </div>

        <div className="session-grid">
          <MoodGrid
            path={playlist.map((t) => [t.valence, t.arousal])}
            pathLabels={playlist.map((t, n) => ({ n: n + 1, title: t.title, artist: t.artist, stage: t.stage }))}
            current={[track.valence, track.arousal]}
            markers={[
              { label: 'start', point: start, color: 'var(--color-start)' },
              { label: 'goal', point: goal, color: 'var(--color-goal)' },
            ]}
          />
        </div>
      </div>
    </section>
  )
}
