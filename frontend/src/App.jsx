// Screen flow (NFR-4: login -> disclaimer -> questionnaire -> playlist -> session, 5 screens):
//   login (FR-1) -> disclaimer (NFR-3, first time only) -> questionnaire (FR-2)
//   -> [crisis (FR-2), if distress] -> playlist (FR-3, FR-5) -> session (FR-4)
// History (top bar): past sessions, each reopened in the playlist screen.
// SHELVED: the FR-6 mood pilot (consent, ordered vs shuffled, debrief, pilot
// results) is unhooked from the app until it is finished. Its code is kept:
// screens/Pilot.jsx, storage.nextCondition, planner.shuffled, `blinded` props.
import { useCallback, useEffect, useState } from 'react'
import { generatePlaylist } from './logic/api.js'
import { isDistress } from './logic/questionnaire.js'
import { estimateMood } from './logic/mood.js'
import { fetchLyricScores } from './logic/lyrics.js'
import { loadCatalog } from './logic/catalog.js'
import { leadArtist } from './logic/scoring.js'
import { resultFromSession, snapshot } from './logic/history.js'
import * as spotify from './spotify.js'
import * as store from './storage.js'
import Questionnaire from './screens/Questionnaire.jsx'
import Playlist from './screens/Playlist.jsx'
import Session from './screens/Session.jsx'
import History from './screens/History.jsx'
import HowCalculated from './screens/HowCalculated.jsx'
import { Crisis, Disclaimer, Login } from './screens/Simple.jsx'
import Loader from './components/Loader.jsx'
import { ROUTES } from './config.js'

const MODE_KEY = 'muiso.mode' // 'spotify' | 'demo'

export default function App() {
  const [user, setUser] = useState(null) // { id, name, spotify: bool }
  const [screen, setScreen] = useState('loading')
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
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
      consent: false, // SHELVED: FR-6 pilot consent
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
      const condition = 'ordered' // SHELVED: FR-6 pilot's shuffled condition (store.nextCondition)
      // FR-3: the user's own listening leads when they are signed in to Spotify,
      // searched in rounds until it covers the mood path, and scored with the
      // same learned mood model as the catalog (its coefficients ship in catalog.json).
      const moodModel = user.spotify ? (await loadCatalog()).meta?.mood_model : null
      const taste = moodModel
        ? await spotify.tasteExplorer((f) => estimateMood(f, moodModel), answers.genres, { artists: answers.artists, similar: answers.similar }).start().catch(() => null)
        : null
      // Variety: random picks among near-equal songs, and songs from the last
      // three sessions are held back unless nothing else fits.
      const recent = store.getSessions(user.id).slice(-3).flatMap((s) => (s.items || []).map((it) => it.song_id))
      // ...and their artists come last among near-equal picks.
      const recentSet = new Set(recent)
      const known = [...(taste?.songs || []), ...(await loadCatalog()).songs]
      const recentArtists = [...new Set(known.filter((s) => recentSet.has(s.song_id)).map(leadArtist))]
      const res = await generatePlaylist(answers, {
        rand: Math.random,
        recent,
        recentArtists,
        personal: taste ? [...taste.songs] : [],
        expand: taste ? () => taste.more().catch(() => null) : null,
        taste: taste?.taste,
        scoreLyrics: fetchLyricScores,
        nudges: store.getNudges(user.id),
        onStage: progress,
      })
      const s = {
        ...base,
        crisis_shown: crisisShown,
        condition,
        // track: display details so History can show this run again (no lyric text).
        items: res.playlist.map((t, position) => ({ position, song_id: t.song_id, explanation: t.explanation, track: snapshot(t) })),
      }
      store.saveSession(user.id, s)
      // Spec section 5: report the usable count and why the rest was dropped.
      const listening = taste ? structuredClone(taste.stats) : null
      if (listening) console.info('Muiso listening pool', listening)
      setResult({ ...res, listening, goalName: answers.goal })
      setScreen('playlist')
      if (user.spotify) resolveTracks(res.playlist, s.session_id)
    } finally {
      setBusy(false)
      setLoading(null)
    }
  }

  // Look up Spotify IDs and album covers in the background so playback,
  // saving and the track list can use them. They are also kept with the saved
  // session so History shows covers without looking them up again.
  async function resolveTracks(playlist, sessionId) {
    const info = await Promise.all(playlist.map((t) => spotify.trackInfo(t).catch(() => ({ id: null, image: null }))))
    const fill = (t, i) => ({ ...t, spotify_id: info[i].id || t.spotify_id || null, image: info[i].image || t.image || null })
    setResult((r) => r && { ...r, playlist: r.playlist.map(fill) })
    const saved = store.getSessions(user.id).find((x) => x.session_id === sessionId)
    if (saved) {
      store.updateSession(user.id, sessionId, {
        items: saved.items.map((it, i) => (it.track && info[i] ? { ...it, track: snapshot(fill(it.track, i)) } : it)),
      })
    }
  }

  // History: reopen a past run in the playlist screen.
  async function openPast(saved) {
    const r = resultFromSession(saved, (await loadCatalog()).songs)
    if (!r) return
    setResult(r)
    setScreen('playlist')
    if (user.spotify && r.playlist.some((t) => !t.image)) resolveTracks(r.playlist, saved.session_id)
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
          <button type="button" className="wordmark" onClick={() => enter(user)} aria-label="Muiso home">Muiso</button>
          <nav className="topbar-nav" aria-label="Account">
            <span className="topbar-user">Signed in as {user.name}{!user.spotify && ' (demo)'}</span>
            <button type="button" className="link" onClick={() => setScreen('questionnaire')}>New session</button>
            <button type="button" className="link" onClick={() => setScreen('history')}>History</button>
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
        <Questionnaire
          onSubmit={submitQuestionnaire}
          busy={busy}
          loadTaste={user.spotify ? spotify.topArtistsAndGenres : null}
          searchArtists={user.spotify ? spotify.findArtists : null}
          similarArtists={user.spotify ? spotify.similarArtists : null}
        />
      )}
      {/* From the intake, the user can continue to their playlist or go back. */}
      {!loading && screen === 'crisis' && <Crisis onBack={leaveCrisis} onContinue={pending ? continueFromCrisis : null} busy={busy} />}
      {!loading && screen === 'playlist' && result && (
        <Playlist
          result={result}
          goalName={result.goalName}
          loggedIn={user.spotify}
          onSave={save}
          onStart={() => setScreen('session')}
          onRestart={() => setScreen('questionnaire')}
          onBack={result.savedAt ? () => setScreen('history') : null}
          onExplain={() => setScreen('how')}
        />
      )}
      {!loading && screen === 'how' && result && (
        <HowCalculated result={result} onBack={() => setScreen('playlist')} />
      )}
      {!loading && screen === 'session' && result && (
        <Session result={result} onEnd={() => setScreen('playlist')} onNudge={(songId, axis, dir) => store.nudgeSong(user.id, songId, axis, dir)} />
      )}
      {!loading && screen === 'history' && (
        <History
          load={() => store.getSessions(user.id)}
          onOpen={openPast}
          onDelete={(id) => store.deleteSession(user.id, id)}
          onNew={() => setScreen('questionnaire')}
        />
      )}
    </main>
  )
}
