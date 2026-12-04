// FR-3 transparency: "How was this calculated?" A diagram of where each
// song's mood came from and how the playlist was put together, in plain words
// first and the exact methods underneath, with this playlist's own numbers.
// Replaces the stats paragraph that used to sit under the playlist heading.
//
// The exact methods named here live in: logic/mood.js + src/tmr/mood_model.py
// (ridge), src/tmr/lyrics.py (emotion classifier), src/tmr/llm_lyrics.py
// (Claude), logic/scoring.js (calm score), logic/planner.js (iso ordering),
// logic/api.js (pool and filters). Keep this page in step with them.
import { useEffect, useState } from 'react'
import { LENGTH_TOLERANCE_MIN, ROUTES } from '../config.js'
import { loadCatalog } from '../logic/catalog.js'
import { AUDIO_FEATURES, EMOTIONS } from '../logic/mood.js'
import { listeningNote } from './Playlist.jsx'

const pt = ([v, a]) => `(valence ${v >= 0 ? '+' : ''}${v.toFixed(2)}, arousal ${a >= 0 ? '+' : ''}${a.toFixed(2)})`
const n = (x) => Number(x).toLocaleString()

/** One holdout metric row from catalog.json meta, e.g. ('ridge', 'valence'). */
const metric = (meta, model, target) => meta?.holdout_metrics?.find((m) => m.model === model && m.target === target)

/** "For this playlist" lines for the lyrics step. */
function lyricsFacts(lyrics) {
  if (!lyrics) return ['Lyrics were not checked for this playlist (it was reopened from History, or you were not signed in to Spotify).']
  if (lyrics.offline) return ['The lyrics service was offline, so your songs were placed by their sound alone. Catalog songs already carry lyric scores.']
  const out = []
  if (lyrics.asked > 0) out.push(`Lyrics read for ${n(lyrics.scored)} of the ${n(lyrics.asked)} songs of yours we sent.`)
  if (lyrics.unchecked > 0) out.push(`${n(lyrics.unchecked)} of your songs in this playlist ran out of time before their lyrics were checked, so their sound alone placed them.`)
  if (lyrics.unread > 0) out.push(`Genius had no usable lyrics for ${n(lyrics.unread)} of your songs in this playlist.`)
  return out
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
  const genres = meta?.mood_model?.genres || []
  const rv = metric(meta, 'ridge', 'valence')
  const ra = metric(meta, 'ridge', 'arousal')
  const bv = metric(meta, 'baseline_mean', 'valence')
  const ba = metric(meta, 'baseline_mean', 'arousal')

  return (
    <section className="how">
      <div className="how-head">
        <h2>How was this calculated?</h2>
        <p className="lead">
          Every song gets a mood: a point on the same grid you used, from unpleasant to pleasant and from calm to
          intense. Muiso works that point out from how the song sounds and what its lyrics say, then lines songs up
          so the playlist starts where you are and ends where you want to be.
        </p>
        <button type="button" className="btn btn-secondary" onClick={onBack}>Back to playlist</button>
      </div>

      {/* Overview diagram: sources feed two kinds of evidence, which feed the
          mood model, which feeds the ordering. */}
      <figure className="how-map" aria-label="Overview of how a playlist is made">
        <div className="how-map-row">
          <span className="how-node how-node-source">Your answers</span>
          <span className="how-node how-node-source">Your Spotify</span>
          <span className="how-node how-node-source">MuSe song catalog</span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node">How it sounds<small>ReccoBeats audio features</small></span>
          <span className="how-node">What the lyrics say<small>Genius + emotion model + Claude</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node how-node-key">Mood score for each song<small>ridge regression</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node">Pick and order<small>iso principle: match, shift, settle</small></span>
        </div>
        <span className="how-arrow" aria-hidden="true">↓</span>
        <div className="how-map-row">
          <span className="how-node how-node-end">Your {goalName} playlist<small>{playlist.length} tracks</small></span>
        </div>
        <figcaption className="muted">Each step is explained below. Open “The exact method” for the technical detail.</figcaption>
      </figure>

      <ol className="how-steps">
        <Step
          no={1}
          title="Where you are, and where you want to go"
          plain="Your spot on the mood grid is the start of the playlist. Your goal sets the end. The songs travel between the two."
          facts={[
            `You started at ${pt(start)}.`,
            `The ${goalName} goal ends at ${pt(goal)}${route.endLabel ? `: ${route.endLabel.toLowerCase()}` : ''}.`,
            route.maxBpm ? `${goalName} only uses songs at or under ${route.maxBpm} BPM.` : null,
          ]}
        >
          <p>
            Valence (pleasantness) and arousal (intensity) are each on a −1 to +1 scale. The start point is exactly where
            you tapped the mood grid. The end point is fixed per goal (spec section 3 routes table).
            {route.maxBpm ? ` BPM is a hard filter: songs above ${route.maxBpm} BPM are removed before anything else.` : ''}
          </p>
          <p>Your stress and wellbeing answers are not used to pick songs. They only decide whether the crisis resources screen is shown first.</p>
        </Step>

        <Step
          no={2}
          title="Where the songs came from"
          plain="Your own listening comes first: your top tracks, Liked Songs, favourite artists, artists like them, and your genres. A catalog of songs with known moods fills any gaps."
          facts={fresh ? [
            result.personalSize > 0 && `${n(fromYou)} of ${playlist.length} tracks come from your Spotify listening (${n(result.personalSize)} of your songs were considered).`,
            filled > 0 && `${n(filled)} track${filled === 1 ? '' : 's'} came from the catalog, because none of your songs sat close enough to that part of the path.`,
            listeningNote(result.listening && { library: result.listening.library }).trim() || null,
            result.listening?.capped > 0 && `${n(result.listening.capped)} songs skipped to keep any one artist from dominating.`,
            result.catalogSource === 'catalog'
              ? `Catalog: ${n(result.catalogSize)} songs from the MuSe dataset.`
              : `Sample catalog of ${result.catalogSize} hand-picked songs (catalog.json was not found).`,
          ] : ['This playlist was reopened from History, so the details of its search were not kept.']}
        >
          <p>
            <strong>Your Spotify</strong> (Spotify Web API, read-only scopes <code>user-top-read</code> and <code>user-library-read</code>):
            top tracks and top artists over short, medium and long term; up to your most recent Liked Songs; more songs by your
            favourite artists; related artists (or, if Spotify withholds that, artists who collaborate with yours); and artists
            searched by your genres. If your familiarity answer was “New”, artists like yours and artists in your genres come first,
            then more by your favourite artists; your top tracks and Liked Songs are not used. “Familiar” works the other way round.
          </p>
          <p>
            <strong>MuSe catalog</strong>: the MuSe dataset (about 90,000 songs with valence, arousal and dominance labels built
            from Last.fm listener tags), joined on Spotify ID and matched to audio features and lyric scores, giving{' '}
            {meta?.n_songs ? n(meta.n_songs) : 'about 1,200'} songs. MuSe labels describe how listeners tag a song, not how it
            affects you.
          </p>
          <p>
            Filters on both: non-English songs are removed (titles or artist names in a non-Latin script, or lyrics the lyrics
            service found to be non-English); at most a few songs per artist; one copy of each song (remasters and live versions merged).
          </p>
        </Step>

        <Step
          no={3}
          title="How each song sounds"
          plain="For every song we look up measurements of its sound: how energetic, how bright or dark, how loud, how acoustic, and its tempo."
          facts={fresh && result.listening ? [listeningNote({ considered: result.listening.considered, noFeatures: result.listening.noFeatures, badBpm: result.listening.badBpm, noMood: result.listening.noMood }).trim() || null] : []}
        >
          <p>
            Source: the <strong>ReccoBeats</strong> audio-features API, which is sent Spotify track IDs only. Features used:{' '}
            {AUDIO_FEATURES.map((f, i) => <span key={f}><code>{f}</code>{i < AUDIO_FEATURES.length - 1 ? ', ' : ''}</span>)},
            plus tempo (BPM). Spotify itself no longer gives these out. Songs with no features are skipped.
            Muiso never plays or analyses the audio itself.
          </p>
        </Step>

        <Step
          no={4}
          title="What the lyrics say"
          plain="We read each song's lyrics to judge their emotional tone, because a cheerful-sounding song can be about heartbreak. Songs with self-harm themes are left out. Lyrics are read and then thrown away; they are never saved."
          facts={fresh ? lyricsFacts(result.lyrics) : []}
        >
          <p>
            Lyrics are fetched from the <strong>Genius API</strong> by Muiso's lyrics service, scored in memory and discarded. Only the
            scores are cached. Two readers score them:
          </p>
          <ol>
            <li>
              <strong>Emotion classifier</strong>: <code>j-hartmann/emotion-english-distilroberta-base</code> (a DistilRoBERTa model
              from Hugging Face) gives a probability for each of {EMOTIONS.length} emotions ({EMOTIONS.join(', ')}). Each emotion has
              a fixed grid point (for example joy = valence +0.8, arousal +0.5), and the probability-weighted average gives the
              lyrics' valence and arousal.
            </li>
            <li>
              <strong>Claude API</strong> (<code>{llm}</code>): reads the lyrics, without the title or artist so it judges the words
              rather than recalling the song, and returns valence and arousal from −1 to +1, a short theme, and content flags. If
              Claude is unavailable, a version of the mood model trained without Claude's inputs is used for those songs instead.
            </li>
          </ol>
          <p>
            A keyword check flags self-harm themes (those songs are dropped) and substance references. Songs Genius has no lyrics for,
            and instrumentals, are placed by their sound alone. Songs whose lyrics were read are preferred; unread ones are only
            used when there aren't enough read ones near the path.
          </p>
        </Step>

        <Step
          no={5}
          title="Turning it all into a mood score"
          plain="A model learned from thousands of songs how sound and lyrics relate to the moods listeners describe. It combines everything above into one point on the mood grid for each song."
          facts={rv && ra ? [`On songs it had never seen, the model's mood ranking agreed with listener labels with a correlation of ${rv.spearman.toFixed(2)} for valence and ${ra.spearman.toFixed(2)} for arousal. That is a real but modest signal: treat each song's point as an estimate.`] : []}
        >
          <p>
            <strong>Ridge regression</strong> (scikit-learn <code>StandardScaler</code> + <code>Ridge(alpha=1.0)</code>), one output
            for valence and one for arousal, trained on the MuSe labels.
            {inputs ? ` ${inputs} inputs` : ' Inputs'}: the {AUDIO_FEATURES.length} audio features; the classifier's lyric valence,
            arousal and {EMOTIONS.length} emotion probabilities; Claude's valence and arousal; a genre bucket
            {genres.length ? ` (${genres.join(', ')} or other)` : ''}; and flags for which of those are present.
            Raw predictions are rescaled to the −1 to +1 grid, centered at 0 so an average song sits in the middle of the
            grid you tapped.
          </p>
          <p>
            <strong>Arousal follows the sound.</strong> Listener tags are a weak guide to how intense a song is to hear (the
            model learns as much from genre as from energy), so the final arousal is{' '}
            {meta?.mood_model?.audio_arousal ? `${Math.round(meta.mood_model.audio_arousal.share * 100)}%` : 'mostly'} an audio
            intensity index, <code>0.5 × energy + 0.3 × loudness − 0.2 × acousticness</code> (each mapped to −1 to +1, then
            scaled like the model's output), and the rest the model's arousal. Tempo is left out here because it already counts
            in the calm score.
          </p>
          <p>
            <strong>Your feedback.</strong> In a guided session you can say a song felt calmer, more intense, sadder or brighter than
            expected. Each tap moves that song {0.15} on the grid for your future playlists (up to 0.6), stored only on this device.
          </p>
          {rv && ra && (
            <p>
              Held-out test (20% of songs): valence MAE {rv.MAE.toFixed(3)}, R² {rv.R2.toFixed(3)}, Spearman {rv.spearman.toFixed(3)};
              arousal MAE {ra.MAE.toFixed(3)}, R² {ra.R2.toFixed(3)}, Spearman {ra.spearman.toFixed(3)}
              {bv && ba ? ` (always-guess-the-average baseline: MAE ${bv.MAE.toFixed(3)} and ${ba.MAE.toFixed(3)})` : ''}.
              Gradient boosting and Claude's ratings on their own were tested and did worse.
            </p>
          )}
          <p>
            The same coefficients score the catalog (out-of-fold, so no song is scored by a model trained on it) and your own songs,
            here in your browser.
          </p>
        </Step>

        <Step
          no={6}
          title="Picking and ordering the songs"
          plain={route.via ? `We draw a route on the mood grid from your mood to your goal. For ${goalName} it bends: energy builds while the mood stays heavy, then settles as it lifts. The first songs match how you feel, the middle ones shift you along, and the last ones settle you at your goal.` : 'We draw a straight line on the mood grid from your mood to your goal and pick songs that sit close to it. The first songs match how you feel, the middle ones shift you along, and the last ones settle you at your goal.'}
          facts={[`${playlist.length} tracks, ${Math.round(playlist.reduce((s, t) => s + t.duration_min, 0))} minutes.`]}
        >
          <p>
            <strong>Candidates</strong>: songs within a corridor around the route (start → goal
            {route.via ? `, through ${route.via.map(pt).join(' and ')}` : ''}), widened until there is about 1.3× the
            session length to choose from.
          </p>
          <p>
            <strong>Calm score</strong>, −1 to +1: <code>0.4 × (−arousal) + 0.3 × tempo + 0.3 × lyric valence</code> (Claude's reading of the lyrics when there is
            one, else the emotion classifier's), where tempo runs from +1
            at 50 BPM to −1 at 150 BPM. For instrumentals, <code>0.5 × (−arousal) + 0.5 × tempo</code>.
          </p>
          <p>
            <strong>Ordering (iso principle)</strong>: the path is split into equal slices. The first song is the one nearest your
            start, the last the one nearest your goal, and distance to the goal never increases from song to song. Within a slice
            the pick maximises <code>calm score × direction + 0.3 × taste match − 0.5 if heard in your last 3 sessions</code>{' '}
            (direction is +1 when calming down, −1 when lifting energy; taste match is 1 for your chosen genres or artists), with a
            random choice among near-equal songs so sessions vary, and artists spread out. Each pick also leans toward its own point
            on the route: a fraction of the way along a straight route, or, on a bent route, the point as far from the goal as that
            slot's songs.
          </p>
          <p>
            <strong>Length</strong>: songs are added or trimmed until the total is within ±{LENGTH_TOLERANCE_MIN} minutes of what you
            chose. <strong>Stages</strong>: first third match, middle third shift, last third settle. Each song's explanation names
            its tempo, sound, lyric tone and where it came from, and says in words (not numbers) how close it sits, because
            song moods are estimates.
          </p>
        </Step>
      </ol>

      <p className="muted how-foot">
        Muiso is a self-care tool, not a clinical or diagnostic one. These moods are estimates from data about songs; how a song
        feels to you may differ.
      </p>
      <button type="button" className="btn btn-secondary" onClick={onBack}>Back to playlist</button>
    </section>
  )
}
