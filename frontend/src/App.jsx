// Screen flow (NFR-4: login -> disclaimer -> questionnaire -> playlist -> session, 5 screens):
//   login (FR-1) -> disclaimer (NFR-3, first time only) -> questionnaire (FR-2)
//   -> [crisis (FR-2), if distress] -> playlist (FR-3, FR-5) -> session (FR-4)
//   -> debrief (FR-6, optional) -> pilot results (FR-6)
// FR-6 pilot: consenting users get an ordered or shuffled playlist (blinded,
// storage.nextCondition), and their before/after mood change is compared.
import { useCallback, useEffect, useState } from 'react'
import { generatePlaylist } from './logic/api.js'
import { explain, shuffled } from './logic/planner.js'
import { isDistress } from './logic/questionnaire.js'
import { estimateMood } from './logic/mood.js'
import { fetchLyricScores } from './logic/lyrics.js'
import { loadCatalog } from './logic/catalog.js'
import * as spotify from './spotify.js'
import * as store from './storage.js'
import Questionnaire from './screens/Questionnaire.jsx'
import Playlist from './screens/Playlist.jsx'
import Session from './screens/Session.jsx'
import { Debrief, PilotResults } from './screens/Pilot.jsx'
import { Crisis, Disclaimer, Login } from './screens/Simple.jsx'
import Loader from './components/Loader.jsx'
import { ROUTES } from './config.js'

const MODE_KEY = 'muiso.mode' // 'spotify' | 'demo'

export default function App() {
  const [user, setUser] = useState(null) // { id, name, spotify: bool }
  const [screen, setScreen] = useState('loading')
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const [session, setSession] = useState(null) // saved session row for the current playlist (FR-6 debrief)
  const [intake, setIntake] = useState(null) // { stress, wellbeing } from the questionnaire; debrief sliders start here (not stored)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(null) // { stage, from, to, goalName } while a playlist is built
  const [pending, setPending] = useState(null) // { answers, base } while the crisis screen is up (FR-2)

  const enter = useCallback((u) => {
    setUser(u)
    setScreen(store.hasAcknowledged(u.id) ? 'questionnaire' : 'disclaimer')
  }, [])

  // FR-1: on load, finish a login redirect or restore the saved login.
  useEffect(() => {
    ;(async () => {
      try {
        const fresh = await spotify.handleRedirect()
        if (fresh) localStorage.setItem(MODE_KEY, 'spotify')
        const mode = localStorage.getItem(MODE_KEY)
        if (mode === 'spotify' && spotify.hasToken()) {
          const me = await spotify.getMe()
          return enter({ id: me.id, name: me.display_name || me.id, spotify: true })
        }
        if (mode === 'demo') return enter({ id: 'demo', name: 'Demo user', spotify: false })
      } catch (e) {
        setError(e.message)
        spotify.logout()
        localStorage.removeItem(MODE_KEY)
      }
      setScreen('login')
    })()
  }, [enter])

  function logout() {
    spotify.logout()
    localStorage.removeItem(MODE_KEY)
    setUser(null)
    setResult(null)
    setScreen('login')
  }

  function deleteData() {
    if (!window.confirm('Delete all your Muiso answers and mood ratings from this device?')) return
    store.clearUserData(user.id)
    logout()
  }

  async function submitQuestionnaire(answers) {
    const base = {
      session_id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      consent: answers.consent,
      pre_valence: answers.mood[0],
      pre_arousal: answers.mood[1],
      pre_stress: answers.stress,
      goal: answers.goal,
      post_valence: null,
      post_arousal: null,
      post_stress: null,
    }

    // FR-2 / FT-2: crisis resources come before the playlist. Nothing is stored
    // yet; the user either continues to generation or returns to the questionnaire.
    if (isDistress(answers)) {
      setPending({ answers, base })
      setScreen('crisis')
      return
    }

    await buildPlaylist(answers, base, false)
  }

  // FR-2: user saw crisis resources and chose to return; record that, no items.
  function leaveCrisis() {
    if (pending) store.saveSession(user.id, { ...pending.base, crisis_shown: true, condition: null, items: [] })
    setPending(null)
    setScreen('questionnaire')
  }

  // FR-2: user saw crisis resources and chose to continue to their playlist.
  async function continueFromCrisis() {
    if (!pending) return
    await buildPlaylist(pending.answers, pending.base, true)
    setPending(null)
  }

  async function buildPlaylist(answers, base, crisisShown) {
    setBusy(true)
    const progress = (stage) => setLoading({ stage, from: answers.mood, to: ROUTES[answers.goal]?.end, goalName: answers.goal })
    progress('gathering')
    try {
      // FR-6: consenting pilot testers get a blinded ordered or shuffled condition.
      const condition = answers.consent ? store.nextCondition(user.id) : 'ordered'
      // FR-3: the user's own listening leads when they are signed in to Spotify,
      // searched in rounds until it covers the mood path, and scored with the
      // same learned mood model as the catalog (its coefficients ship in catalog.json).
      const moodModel = user.spotify ? (await loadCatalog()).meta?.mood_model : null
      const taste = moodModel
        ? await spotify.tasteExplorer((f) => estimateMood(f, moodModel), answers.genres).start().catch(() => null)
        : null
      // Variety: random picks among near-equal songs, and songs from the last
      // three sessions are held back unless nothing else fits.
      const recent = store.getSessions(user.id).slice(-3).flatMap((s) => (s.items || []).map((it) => it.song_id))
      const res = await generatePlaylist(answers, {
        rand: Math.random,
        recent,
        personal: taste ? [...taste.songs] : [],
        expand: taste ? () => taste.more().catch(() => null) : null,
        taste: taste?.taste,
        scoreLyrics: fetchLyricScores,
        onStage: progress,
      })
      if (condition === 'shuffled') {
        res.playlist = shuffled(res.playlist).map((t) => ({ ...t, explanation: explain(t, t.stage, res.start, res.goal) }))
      }
      const s = {
        ...base,
        crisis_shown: crisisShown,
        condition,
        items: res.playlist.map((t, position) => ({ position, song_id: t.song_id, explanation: t.explanation })),
      }
      store.saveSession(user.id, s)
      setSession(s)
      setIntake({ stress: answers.stress, wellbeing: answers.wellbeing })
      setResult({ ...res, goalName: answers.goal })
      setScreen('playlist')
      if (user.spotify) resolveTracks(res.playlist)
    } finally {
      setBusy(false)
      setLoading(null)
    }
  }

  // FR-6: post-session debrief. Distress-level answers trigger crisis resources.
  function submitDebrief(d) {
    store.updateSession(user.id, session.session_id, {
      post_valence: d.mood[0],
      post_arousal: d.mood[1],
      post_stress: d.stress,
      debrief_skipped: false,
    })
    setScreen(isDistress(d) ? 'crisis' : 'pilot')
  }

  function skipDebrief() {
    store.updateSession(user.id, session.session_id, { debrief_skipped: true })
    setScreen('pilot')
  }

  const blinded = session?.consent // pilot testers don't see stage cues that reveal the condition

  // Look up Spotify IDs and album covers in the background so playback,
  // saving and the track list can use them.
  async function resolveTracks(playlist) {
    const info = await Promise.all(playlist.map((t) => spotify.trackInfo(t).catch(() => ({ id: null, image: null }))))
    setResult((r) => r && {
      ...r,
      playlist: r.playlist.map((t, i) => ({ ...t, spotify_id: info[i].id || t.spotify_id || null, image: info[i].image || t.image || null })),
    })
  }

  async function save() {
    const tracks = result.playlist
    const ids = await Promise.all(tracks.map((t) => t.spotify_id || spotify.resolveTrack(t).catch(() => null)))
    const found = ids.filter(Boolean)
    if (found.length === 0) throw new Error('None of the tracks were found on Spotify')
    const date = new Date().toLocaleDateString()
    const pl = await spotify.savePlaylist(
      `Muiso: ${result.goalName} (${date})`,
      `Made by Muiso. Moves from how you felt toward ${result.goalName.toLowerCase()}.`,
      found,
    )
    return {
      url: pl.external_urls?.spotify,
      missing: tracks.filter((_, i) => !ids[i]).map((t) => t.title),
    }
  }

  return (
    <main className={`app screen-${screen}`}>
      {/* The aura: two still blooms coloured by mood (aura.js, useAura). */}
      <div id="aura" className="aura" aria-hidden="true" data-state="off" />
      {user && (
        <header className="topbar">
          <span className="wordmark">Muiso</span>
          <nav className="topbar-nav" aria-label="Account">
            <span className="topbar-user">Signed in as {user.name}{!user.spotify && ' (demo)'}</span>
            <button type="button" className="link" onClick={() => setScreen('questionnaire')}>New session</button>
            <button type="button" className="link" onClick={() => setScreen('pilot')}>Pilot results</button>
            <button type="button" className="link" onClick={deleteData}>Delete my data</button>
            <button type="button" className="link" onClick={logout}>Log out</button>
          </nav>
        </header>
      )}
      {/* The load screen takes over while the app starts or a playlist is built. */}
      {(screen === 'loading' || loading) && <Loader {...(loading || {})} />}
      {!loading && screen === 'login' && (
        <Login
          error={error}
          onSpotify={() => spotify.login()}
          onDemo={() => {
            localStorage.setItem(MODE_KEY, 'demo')
            enter({ id: 'demo', name: 'Demo user', spotify: false })
          }}
        />
      )}
      {!loading && screen === 'disclaimer' && (
        <Disclaimer
          onAccept={() => {
            store.acknowledge(user.id)
            setScreen('questionnaire')
          }}
        />
      )}
      {!loading && screen === 'questionnaire' && (
        <Questionnaire onSubmit={submitQuestionnaire} busy={busy} loadTaste={user.spotify ? spotify.topArtistsAndGenres : null} />
      )}
      {/* From the intake, the user can continue to their playlist; from the debrief there is nothing pending. */}
      {!loading && screen === 'crisis' && <Crisis onBack={leaveCrisis} onContinue={pending ? continueFromCrisis : null} busy={busy} />}
      {!loading && screen === 'playlist' && result && (
        <Playlist
          result={result}
          goalName={result.goalName}
          blinded={blinded}
          loggedIn={user.spotify}
          onSave={save}
          onStart={() => setScreen('session')}
          onRestart={() => setScreen('questionnaire')}
        />
      )}
      {!loading && screen === 'session' && result && (
        <Session result={result} blinded={blinded} onEnd={() => setScreen(session ? 'debrief' : 'playlist')} />
      )}
      {!loading && screen === 'debrief' && session && <Debrief initial={intake} onSubmit={submitDebrief} onSkip={skipDebrief} />}
      {!loading && screen === 'pilot' && <PilotResults sessions={store.getSessions(user.id)} onBack={() => setScreen('questionnaire')} />}
    </main>
  )
}
