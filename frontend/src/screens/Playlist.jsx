// FR-3 (show playlist + explanations), FR-5 (save to Spotify).
import { useState } from 'react'
import MoodGrid from '../components/MoodGrid.jsx'
import MoodRibbon from '../components/MoodRibbon.jsx'
import MoodTags from '../components/MoodTags.jsx'
import { moodColor, useAura } from '../aura.js'

export const fmtMin = (m) => `${Math.floor(m)}:${String(Math.round((m % 1) * 60)).padStart(2, '0')}`

const sum = (o = {}) => Object.values(o).reduce((a, b) => a + b, 0)
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

/** FR-3 / spec section 5: what Muiso read from the user's Spotify and why songs were dropped. */
export function listeningNote(stats) {
  if (!stats) return ''
  const { library = {}, considered, capped = 0, noFeatures, badBpm = 0, noMood = 0 } = stats
  const parts = []
  if (library.denied) parts.push('Muiso could not read your Liked Songs on this login. Log out and back in to allow it.')
  else if (library.total > library.read) parts.push(`Read your ${library.read.toLocaleString()} most recent Liked Songs (of ${library.total.toLocaleString()}).`)
  else if (library.read) parts.push(`Read all ${plural(library.read, 'Liked Song')}.`)
  const seen = sum(considered)
  if (seen) {
    const dropped = [
      sum(noFeatures) && `${sum(noFeatures).toLocaleString()} had no audio features on ReccoBeats`,
      badBpm && `${badBpm.toLocaleString()} had no usable BPM`,
      noMood && `${noMood.toLocaleString()} could not be mood-scored`,
      capped && `${capped.toLocaleString()} skipped to keep any one artist from dominating`,
    ].filter(Boolean)
    parts.push(`Looked at ${plural(seen, 'track')}${dropped.length ? `: ${dropped.join(', ')}.` : '.'}`)
  }
  return parts.length ? `${parts.join(' ')} ` : ''
}

// onBack: set when the playlist was reopened from History (result.savedAt).
export default function Playlist({ result, goalName, blinded, loggedIn, onSave, onStart, onRestart, onBack = null }) {
  const { playlist, start, goal, elapsedMs } = result
  const [saveState, setSaveState] = useState({ status: 'idle' })
  const total = playlist.reduce((s, t) => s + t.duration_min, 0)
  useAura(start, goal)

  async function save() {
    setSaveState({ status: 'saving' })
    try {
      const res = await onSave()
      setSaveState({ status: 'saved', ...res })
    } catch (e) {
      setSaveState({ status: 'error', message: e.message })
    }
  }

  return (
    <section className="playlist">
      <div className="playlist-head">
        <h2>Your {goalName} playlist</h2>
        <p className="muted num">
          {playlist.length} tracks, {fmtMin(total)} total.{' '}
          {result.savedAt
            ? `From ${new Date(result.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
            : `Generated in ${(elapsedMs / 1000).toFixed(2)} s.`}
        </p>
        {/* Where this playlist's songs came from (only known for a fresh build). */}
        {!result.savedAt && <p className="muted test-note">
          {result.catalogSource === 'catalog'
            ? `Catalog of ${result.catalogSize.toLocaleString()} MuSe songs.`
            : `Sample catalog (${result.catalogSize} hand-picked songs; catalog.json not found).`}{' '}
          {result.personalSize > 0 && `${result.fromYou} of ${playlist.length} tracks come from your Spotify listening (${result.personalSize} of your songs scored`}
          {result.personalSize > 0 && (result.search?.rounds ? `, ${result.search.rounds} extra search round${result.search.rounds === 1 ? '' : 's'}). ` : '). ')}
          {result.search?.filled > 0 && `${result.search.filled} filler track${result.search.filled === 1 ? '' : 's'} from outside your listening, because none of your songs reached that mood. `}
          {listeningNote(result.listening)}
          {result.lyrics?.asked > 0 &&
            (result.lyrics.offline
              ? 'Lyrics service offline, so your songs use audio features only. '
              : `Lyrics scored live for ${result.lyrics.scored} of ${result.lyrics.asked} of your songs. `)}
          {result.lyrics?.unchecked > 0 &&
            `${result.lyrics.unchecked} of your songs in this playlist ran out of time before their lyrics were checked. `}
          {result.lyrics?.unread > 0 &&
            `No lyrics found for ${result.lyrics.unread} of your songs in this playlist, so their themes are unchecked. `}
        </p>}
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={onStart}>Start guided session</button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={save}
            disabled={!loggedIn || saveState.status === 'saving' || saveState.status === 'saved'}
          >
            {saveState.status === 'saving' ? 'Saving…' : 'Save to Spotify'}
          </button>
          {onBack && <button type="button" className="btn btn-quiet" onClick={onBack}>Back to history</button>}
          <button type="button" className="btn btn-quiet" onClick={onRestart}>{onBack ? 'New session' : 'Start over'}</button>
        </div>
        {!loggedIn && <p className="muted">Log in with Spotify to save this playlist.</p>}
        <div role="status">
          {saveState.status === 'saved' && (
            <p>
              Saved to your Spotify library as a private playlist.{' '}
              <a href={saveState.url} target="_blank" rel="noreferrer">Open in Spotify</a>
              {saveState.missing?.length > 0 && <> ({saveState.missing.length} track(s) not found on Spotify: {saveState.missing.join(', ')})</>}
            </p>
          )}
          {saveState.status === 'error' && <p className="error">Could not save: {saveState.message}</p>}
        </div>
      </div>

      {!blinded && (
        <div className="playlist-path">
          <MoodRibbon playlist={playlist} />
          <MoodGrid
            path={playlist.map((t) => [t.valence, t.arousal])}
            pathLabels={playlist.map((t, n) => ({ n: n + 1, title: t.title, artist: t.artist, stage: t.stage }))}
            markers={[
              { label: 'you now', point: start, color: 'var(--color-start)' },
              { label: 'goal', point: goal, color: 'var(--color-goal)' },
            ]}
          />
        </div>
      )}

      <ol className="tracks">
        {playlist.map((t, n) => (
          <li key={`${n}-${t.song_id}`} className="track">
            <span className={`track-art${t.image ? ' has-cover' : ''}`}>
              {t.image && (
                <a href={`https://open.spotify.com/track/${t.spotify_id}`} target="_blank" rel="noreferrer" aria-label={`Open ${t.title} in Spotify`}>
                  <img src={t.image} alt="" width="56" height="56" loading="lazy" />
                </a>
              )}
              <span
                className="track-no num"
                style={blinded ? undefined : { background: moodColor([t.valence, t.arousal]) }}
                aria-hidden="true"
              >
                {n + 1}
              </span>
            </span>
            <div className="track-main">
              <p className="track-title">
                <strong>{t.title}</strong> by {t.artist}
              </p>
              <MoodTags tags={t.mood_tags} />
              <p className="track-why">
                {!blinded && <span className={`stage-tag stage-${t.stage}`}>{t.stage}</span>} {t.explanation}
              </p>
            </div>
            <p className="track-meta muted num">
              {[t.genre, t.bpm ? `${Math.round(t.bpm)} BPM` : null, t.duration_min ? fmtMin(t.duration_min) : null].filter(Boolean).join(', ')}
            </p>
          </li>
        ))}
      </ol>
    </section>
  )
}
