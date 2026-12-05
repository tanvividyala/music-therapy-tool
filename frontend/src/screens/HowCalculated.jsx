// FR-3 transparency: "How was this calculated?" A diagram of where each
// song's mood came from and how the playlist was put together, in plain words
// first and the exact methods underneath, with this playlist's own numbers.
// Kept short on purpose: one line per step, detail folded away.
//
// The exact methods named here live in: logic/mood.js + src/tmr/mood_model.py
// (ridge), src/tmr/lyrics.py (emotion classifier), src/tmr/llm_verify.py
// (Claude's playlist check), logic/scoring.js (calm score), logic/planner.js (iso ordering),
// logic/api.js (pool and filters). Keep this page in step with them.
import { useEffect, useState } from 'react'
import { LENGTH_TOLERANCE_MIN, ROUTES } from '../config.js'
import { loadCatalog } from '../logic/catalog.js'
import { AUDIO_FEATURES } from '../logic/mood.js'

const pt = ([v, a]) => `(valence ${v >= 0 ? '+' : ''}${v.toFixed(2)}, arousal ${a >= 0 ? '+' : ''}${a.toFixed(2)})`
const n = (x) => Number(x).toLocaleString()

/** One holdout metric row from catalog.json meta, e.g. ('ridge', 'valence'). */
const metric = (meta, model, target) => meta?.holdout_metrics?.find((m) => m.model === model && m.target === target)

/** "For this playlist" lines for the final check step. */
function checkFacts(check) {
  if (!check) return []
  if (check.offline || check.rounds === 0) return ['The check was unavailable this time, so the playlist is shown as planned.']
  const swapped = check.replaced ? ` ${n(check.replaced)} ${check.replaced === 1 ? 'song was' : 'songs were'} swapped for a better fit.` : ' Every song fit.'
  return [`Claude checked ${n(check.checked)} of ${n(check.checked + check.unchecked)} songs.${swapped}`]
}

/** "For this playlist" lines for the lyrics step. */
function lyricsFacts(lyrics) {
  if (!lyrics) return []
  if (lyrics.offline) return ['The lyrics service was offline, so songs were placed by sound alone.']
  return lyrics.asked > 0 ? [`Lyrics read for ${n(lyrics.scored)} of ${n(lyrics.asked)} of your songs.`] : []
}

function Step({ no, title, plain, facts = [], children }) {
  return (
    <li className="how-step">
      <span className="how-step-no num" aria-hidden="true">{no}</span>
      <div className="how-step-body">
        <h3>{title}</h3>
        <p className="how-plain">{plain}</p>
        {facts.filter(Boolean).length > 0 && (
          <ul className="how-facts" aria-label="For this playlist">
            {facts.filter(Boolean).map((f) => <li key={f}>{f}</li>)}
          </ul>
        )}
        <details className="how-exact">
          <summary>The exact method</summary>
          <div className="how-exact-body">{children}</div>
        </details>
      </div>
    </li>
  )
}

export default function HowCalculated({ result, onBack }) {
  const [meta, setMeta] = useState(null)
  useEffect(() => { loadCatalog().then((c) => setMeta(c.meta)).catch(() => {}) }, [])
  // Open at the top of the page, not where the playlist was scrolled to.
  useEffect(() => { document.querySelector('.how')?.scrollIntoView?.({ block: 'start' }) }, [])

  const { playlist, start, goal, goalName } = result
  const route = ROUTES[goalName] || {}
  const fresh = !result.savedAt // build stats are only known for a fresh playlist
  const fromYou = playlist.filter((t) => t.source).length
  const filled = playlist.filter((t) => t.gapFill).length
  const llm = meta?.llm_model || 'claude-haiku-5-5'
  const inputs = meta?.mood_model?.columns?.length
  const rv = metric(meta, 'ridge', 'valence')
  const ra = metric(meta, 'ridge', 'arousal')
  const bv = metric(meta, 'baseline_mean', 'valence')
  const ba = metric(meta, 'baseline_mean', 'arousal')
  const minutes = Math.round(playlist.reduce((s, t) => s + t.duration_min, 0))

  return (
    <section className="how">
      <div className="how-head">
        <h2>How was this calculated?</h2>
        <p className="lead">
          Each song gets a mood score from how it sounds and what its lyrics say. Then the songs are put in order
          from where you are to where you want to be.
        </p>
        <button type="button" className="btn btn-secondary" onClick={onBack}>Back to playlist</button>
      </div>

      {/* Overview diagram: sources → evidence → mood model → playlist. */}
      <figure className="how-map" aria-label="Overview of how a playlist is made">
        <div className="how-map-row">
          <span className="how-node how-node-source">Your answers</span>
          <span className="how-node how-node-source">Your Spotify</span>
          <span className="how-node how-node-source">MuSe catalog</span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node">Sound<small>ReccoBeats</small></span>
          <span className="how-node">Lyrics<small>Genius + DistilRoBERTa</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node how-node-key">Mood score<small>ridge regression</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node">Final check<small>Claude</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node how-node-end">Your {goalName} playlist<small>{playlist.length} tracks</small></span>
        </div>
      </figure>

      <ol className="how-steps">
        <Step
          no={1}
          title="Start and goal"
          plain="Your spot on the mood grid is the start. Your goal sets the end."
          facts={[
            `You started at ${pt(start)}.`,
            `${goalName} ends at ${pt(goal)}.`,
            route.maxBpm ? `Only songs at or under ${route.maxBpm} BPM.` : null,
          ]}
        >
          <p>
            Valence (pleasantness) and arousal (intensity) run from −1 to +1. Stress and wellbeing answers only decide
            whether crisis resources are shown. They don't pick songs.
          </p>
        </Step>

        <Step
          no={2}
          title="Where the songs came from"
          plain="Your Spotify listening comes first. A catalog of songs with known moods fills any gaps."
          facts={fresh ? [
            result.personalSize > 0 && `${n(fromYou)} of ${playlist.length} tracks are from your listening.`,
            filled > 0 && `${n(filled)} from the catalog.`,
          ] : []}
        >
          <p>
            From Spotify: your top tracks, Liked Songs, favourite and similar artists, and your genres (read-only scopes{' '}
            <code>user-top-read</code> and <code>user-library-read</code>). The catalog is the MuSe dataset
            ({meta?.n_songs ? n(meta.n_songs) : 'about 1,200'} songs, labelled from Last.fm tags). Non-English songs and
            duplicates are removed.
          </p>
        </Step>

        <Step
          no={3}
          title="Sound and lyrics"
          plain="We look up each song's energy, loudness and tempo, and read its lyrics for emotional tone. Lyrics are never saved."
          facts={fresh ? lyricsFacts(result.lyrics) : []}
        >
          <p>
            Audio features come from the <strong>ReccoBeats</strong> API ({AUDIO_FEATURES.join(', ')}, tempo). Lyrics come
            from Genius and are scored by an emotion classifier (DistilRoBERTa) running on our own server. Songs with
            self-harm themes are dropped. Instrumentals are placed by sound alone.
          </p>
        </Step>

        <Step
          no={4}
          title="Mood score"
          plain="A model trained on thousands of songs turns sound and lyrics into one point on the mood grid. Treat it as an estimate."
          facts={rv && ra ? [`Agreement with listener labels on unseen songs: ${rv.spearman.toFixed(2)} for valence, ${ra.spearman.toFixed(2)} for arousal.`] : []}
        >
          <p>
            <strong>Ridge regression</strong> trained on MuSe labels{inputs ? `, with ${inputs} inputs` : ''}: audio features,
            lyric scores and genre. Arousal leans mostly on energy and loudness. Feedback you give during a session nudges a
            song's score, on this device only.
          </p>
          {rv && ra && (
            <p>
              Held-out MAE: valence {rv.MAE.toFixed(3)}, arousal {ra.MAE.toFixed(3)}
              {bv && ba ? ` (guess-the-average baseline: ${bv.MAE.toFixed(3)} and ${ba.MAE.toFixed(3)})` : ''}.
            </p>
          )}
        </Step>

        <Step
          no={5}
          title="Ordering"
          plain="Songs follow a path from your mood to your goal. The first ones match you, the middle ones shift you, and the last ones settle you."
          facts={[`${playlist.length} tracks, ${minutes} minutes.`]}
        >
          <p>
            Calm score: <code>0.4 × (−arousal) + 0.3 × tempo + 0.3 × lyric valence</code>. Distance to the goal never
            increases from song to song, your genres and artists get a boost, and the total stays within
            ±{LENGTH_TOLERANCE_MIN} minutes of the length you chose.
          </p>
        </Step>

        <Step
          no={6}
          title="Final check"
          plain="Claude reads the finished playlist once and swaps out any song whose lyrics work against its place in your session."
          facts={fresh ? checkFacts(result.check) : []}
        >
          <p>
            One call to the <strong>Claude API</strong> (<code>{llm}</code>) with each song's stage, mood estimate, audio
            features and lyrics. Titles and artists are not sent. It returns the mood tags shown on each song and flags
            songs that clearly don't fit, for example aggressive lyrics in a Sleep session's settle stage. A flagged song
            is replaced by the closest unused song that keeps the path in order, and replacements are checked once more.
          </p>
        </Step>
      </ol>

      <p className="muted how-foot">
        Muiso is a self-care tool, not a clinical one. Song moods are estimates, and a song may feel different to you.
      </p>
      <button type="button" className="btn btn-secondary" onClick={onBack}>Back to playlist</button>
    </section>
  )
}
