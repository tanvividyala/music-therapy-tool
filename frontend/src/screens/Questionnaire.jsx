// FR-2: mood, stress (1-10), wellbeing items, goal, texture, length, genres.
import { useEffect, useState } from 'react'
import MoodGrid from '../components/MoodGrid.jsx'
import WellbeingSliders, { initialWellbeing, wellbeingAnswered } from '../components/WellbeingSliders.jsx'
import TastePicker from '../components/TastePicker.jsx'
import { loadCatalog } from '../logic/catalog.js'
import { GOAL_TAGS, ROUTES, SESSION_LENGTHS } from '../config.js'
import { describeMood, recommendGoal } from '../logic/questionnaire.js'
import { RESTING, useAura } from '../aura.js'

// One choice rendered as a soft chip; the real radio stays in the label.
function Chip({ name, checked, onChange, disabled, children }) {
  return (
    <label className={`chip${disabled ? ' is-disabled' : ''}`}>
      <input type="radio" className="visually-hidden" name={name} checked={checked} onChange={onChange} disabled={disabled} />
      <span>{children}</span>
    </label>
  )
}

export default function Questionnaire({ onSubmit, loadTaste, searchArtists = null, similarArtists = null, busy }) {
  const [mood, setMood] = useState(null)
  const [stress, setStress] = useState(5)
  const [wellbeing, setWellbeing] = useState(initialWellbeing)
  const [goal, setGoal] = useState(null)
  const [texture, setTexture] = useState({ lyrics: '', loudness: '', familiarity: '' })
  const [length, setLength] = useState(30)
  const [genres, setGenres] = useState([])
  const [artists, setArtists] = useState([])
  const [similar, setSimilar] = useState(true)
  const [top, setTop] = useState({ genres: [], artists: [] }) // from Spotify
  const [library, setLibrary] = useState({ genres: [], artists: [] }) // from the catalog

  // Step 6: pre-fill from Spotify when logged in: the top few genres and
  // artists start chosen, the rest are offered as suggestions.
  useEffect(() => {
    if (!loadTaste) return
    loadTaste()
      .then((t) => {
        setTop(t)
        setGenres((g) => (g.length ? g : t.genres.slice(0, 4)))
        setArtists((a) => (a.length ? a : t.artists.slice(0, 4)))
      })
      .catch(() => {})
  }, [loadTaste])

  // Genre autocomplete and (without Spotify) artist search use the catalog.
  useEffect(() => {
    loadCatalog()
      .then((c) => {
        const count = (key) => {
          const n = {}
          for (const s of c.songs) for (const v of String(s[key] || '').split(',')) {
            const k = v.trim()
            if (k && k !== 'unknown') n[k] = (n[k] || 0) + 1
          }
          return Object.keys(n).sort((a, b) => n[b] - n[a])
        }
        setLibrary({ genres: count('genre'), artists: count('artist') })
      })
      .catch(() => {})
  }, [])

  // The aura sits on the chosen mood, and leans toward the goal once one is picked.
  useAura(mood || RESTING, goal && ROUTES[goal] ? ROUTES[goal].end : mood || RESTING)

  const rec = mood ? recommendGoal(mood) : null
  // FR-2: the yes/no safety question has no default, so it must be answered.
  const answered = wellbeingAnswered(wellbeing)
  const ready = mood && goal && ROUTES[goal] && answered && !busy

  function submit(e) {
    e.preventDefault()
    if (!ready) return
    onSubmit({
      mood,
      stress,
      wellbeing,
      goal,
      texture,
      length,
      genres,
      artists,
      similar: similar && artists.length > 0,
    })
  }

  const tex = (field, title, options) => (
    <div className="choice-row" role="radiogroup" aria-label={title}>
      <span className="choice-title">{title}</span>
      <div className="chips">
        {options.map(([val, label]) => (
          <Chip key={val} name={field} checked={texture[field] === val} onChange={() => setTexture({ ...texture, [field]: val })}>
            {label}
          </Chip>
        ))}
      </div>
    </div>
  )

  return (
    <form className="questionnaire" onSubmit={submit}>
      <div className="q-head">
        <h2>How are you doing?</h2>
        <p className="muted">Takes about 2 minutes.</p>
      </div>

      <fieldset className="step step-mood">
        <legend>1. How are you feeling right now?</legend>
        <p className="muted">Click the spot on the grid that best matches your mood.</p>
        <MoodGrid value={mood} onChange={setMood} goal={goal && ROUTES[goal] ? { point: ROUTES[goal].end, label: goal } : null} />
        {mood && <p className="mood-read">You feel: {describeMood(mood)}</p>}
      </fieldset>

      <div className="q-steps">
        <fieldset className="step">
          <legend>2. Stress and wellbeing</legend>
          <label className="range">
            <span>
              Stress level right now: <strong className="num">{stress}</strong> / 10
            </span>
            <input type="range" min={1} max={10} value={stress} onChange={(e) => setStress(Number(e.target.value))} />
          </label>
          <WellbeingSliders value={wellbeing} onChange={setWellbeing} />
        </fieldset>

        <fieldset className="step">
          <legend>3. Where do you want to end up?</legend>
          {rec && (
            <p className="suggestion">
              <strong>Suggestion:</strong> {rec.message}{' '}
              {goal !== rec.goal && (
                <button type="button" className="btn btn-quiet" onClick={() => setGoal(rec.goal)}>Use {rec.goal}</button>
              )}
            </p>
          )}
          <div className="chips">
            {GOAL_TAGS.map((g) => (
              <Chip key={g} name="goal" disabled={!ROUTES[g]} checked={goal === g} onChange={() => setGoal(g)}>
                {g}
                {!ROUTES[g] && <span className="chip-note"> (coming soon)</span>}
              </Chip>
            ))}
          </div>
          {goal && ROUTES[goal] && (
            <p className="muted">
              {goal}: towards {ROUTES[goal].endLabel.toLowerCase()}.
            </p>
          )}
        </fieldset>

        <fieldset className="step">
          <legend>4. Texture (optional)</legend>
          {tex('lyrics', 'Vocals', [['lyrics', 'Lyrics'], ['instrumental', 'Instrumental'], ['', 'No preference']])}
          {tex('loudness', 'Volume', [['soft', 'Soft'], ['loud', 'Loud'], ['', 'No preference']])}
          {tex('familiarity', 'Familiarity', [['familiar', 'Familiar'], ['new', 'New'], ['', 'No preference']])}
        </fieldset>

        <fieldset className="step">
          <legend>5. Session length</legend>
          <div className="chips">
            {SESSION_LENGTHS.map((l) => (
              <Chip key={l} name="length" checked={length === l} onChange={() => setLength(l)}>
                <span className="num">{l}</span> min
              </Chip>
            ))}
          </div>
        </fieldset>

        <fieldset className="step">
          <legend>6. Genres and artists</legend>
          <p className="muted">Optional. Songs that match lead the playlist when they fit your mood path.</p>
          <TastePicker
            genres={genres}
            onGenres={setGenres}
            artists={artists}
            onArtists={setArtists}
            similar={similar}
            onSimilar={setSimilar}
            vocab={library.genres}
            topGenres={top.genres}
            topArtists={top.artists}
            localArtists={library.artists}
            searchArtists={searchArtists}
            similarArtists={similarArtists}
          />
        </fieldset>

        <div className="submit-bar">
          {!ready && !busy && (
            <p className="muted">
              Still needed: {[!mood && 'mood', !answered && 'the safety question', !goal && 'goal'].filter(Boolean).join(', ')}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={!ready}>
            {busy ? 'Building your playlist…' : 'Build my playlist'}
          </button>
        </div>
      </div>
    </form>
  )
}
