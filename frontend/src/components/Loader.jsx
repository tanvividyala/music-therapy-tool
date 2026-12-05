// Load screen while a playlist is built (NFR-1: up to about a minute).
// A little mood blob breathes slowly, tinted from the user's current mood to
// their goal (the iso principle again), with a breathing cue to follow while
// they wait. The status line follows the real build steps.
import { useEffect, useState } from 'react'
import { moodColor } from '../aura.js'

const STAGES = {
  start: 'Getting things ready',
  gathering: 'Tuning in to your music',
  // The slowest step, so it cycles through a few phrases while it runs.
  lyrics: ['Reading lyrics, gently', 'Listening for the softer words', 'Weighing each song\'s mood'],
  checking: 'Making sure each song fits',
  ordering: 'Charting your path',
}

const BREATH_MS = 4000 // matches the blob's 8s breathe animation: 4s in, 4s out
const PHRASE_MS = 3500

export default function Loader({ stage = 'start', from = null, to = null, goalName = null }) {
  const [inhale, setInhale] = useState(true)
  useEffect(() => {
    const id = setInterval(() => setInhale((x) => !x), BREATH_MS)
    return () => clearInterval(id)
  }, [])

  // Restart the phrase cycle whenever the build moves to a new step.
  const [tick, setTick] = useState(0)
  useEffect(() => {
    setTick(0)
    const id = setInterval(() => setTick((t) => t + 1), PHRASE_MS)
    return () => clearInterval(id)
  }, [stage])

  const entry = STAGES[stage] || STAGES.start
  const text =
    stage === 'ordering' && goalName
      ? `Charting a path to ${goalName}`
      : Array.isArray(entry) ? entry[tick % entry.length] : entry
  const style = {
    '--blob-from': from ? moodColor(from) : 'var(--aura-from)',
    '--blob-to': to ? moodColor(to) : 'var(--aura-to)',
  }

  return (
    <section className="loader" style={style} aria-label="Loading">
      <div className="loader-stage" aria-hidden="true">
        <span className="loader-note n1">♪</span>
        <span className="loader-note n2">♫</span>
        <span className="loader-note n3">♪</span>
        <div className="loader-blob">
          <span className="loader-face">
            <span className="loader-eye" />
            <span className="loader-eye" />
            <span className="loader-smile" />
          </span>
        </div>
      </div>
      <p className="loader-status" role="status">
        {text}
        <span className="loader-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
      </p>
      <p className="loader-breath muted" aria-hidden="true">{inhale ? 'breathe in…' : 'breathe out…'}</p>
    </section>
  )
}
