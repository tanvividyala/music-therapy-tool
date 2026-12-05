// @vitest-environment jsdom
// Acceptance criteria from spec.md that App.test.jsx does not already cover:
//   FR-1  stays signed in across a browser restart (saved and expired tokens)
//   FR-5 / FT-3  saved playlist has the same tracks in the same order
//   NFR-2 only the needed scopes; answers readable only by their own user
//   NFR-3 disclaimer must be acknowledged, once per user
//   FT-1 / FT-2 postconditions: what is (and is not) stored for a session
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'
import { SPOTIFY_SCOPES } from './config.js'
import * as spotify from './spotify.js'
import * as store from './storage.js'

const json = (status, body) => new Response(body === null ? null : JSON.stringify(body), { status })
const TOKEN = 'muiso.spotify.token'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

function clickGrid(x, y) {
  const svg = screen.getByRole('button', { name: /Mood grid/ })
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 260, height: 260 })
  fireEvent.click(svg, { clientX: x, clientY: y })
}

async function demoToQuestionnaire() {
  render(<App />)
  fireEvent.click(await screen.findByText(/demo mode/))
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
}

function answer({ distress }) {
  fireEvent.change(document.querySelector('input[name="hopeless"]'), { target: { value: distress ? 10 : 1 } })
  fireEvent.click(document.querySelector(`input[name="cope"][value="${distress ? 'yes' : 'no'}"]`))
}

// A Spotify that knows one user and answers everything else with empty lists.
function fakeSpotify({ tokenCalls = [] } = {}) {
  const fetch = vi.fn(async (url, opts = {}) => {
    const u = String(url)
    if (u.includes('accounts.spotify.com/api/token')) {
      tokenCalls.push(Object.fromEntries(new URLSearchParams(String(opts.body))))
      return json(200, { access_token: 'fresh', refresh_token: 'r2', expires_in: 3600, scope: SPOTIFY_SCOPES.join(' ') })
    }
    if (u.endsWith('/v1/me')) return json(200, { id: 'listener1', display_name: 'Listener' })
    return json(200, { items: [], artists: { items: [] }, tracks: { items: [] } })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('FR-1: stays signed in across sessions until logout', () => {
  it('a saved login lands on the home page without the login screen (browser restart)', async () => {
    localStorage.setItem('muiso.mode', 'spotify')
    localStorage.setItem(TOKEN, JSON.stringify({ access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600e3 }))
    store.acknowledge('listener1')
    fakeSpotify()
    render(<App />)
    expect(await screen.findByText('Build my playlist')).toBeTruthy()
    expect(screen.queryByText('Log in with Spotify')).toBeNull()
  })

  it('an expired access token is refreshed silently, still without the login screen', async () => {
    localStorage.setItem('muiso.mode', 'spotify')
    localStorage.setItem(TOKEN, JSON.stringify({ access_token: 'old', refresh_token: 'r', expires_at: Date.now() - 1000 }))
    const tokenCalls = []
    fakeSpotify({ tokenCalls })
    render(<App />)
    expect(await screen.findByText('Before you start')).toBeTruthy() // first visit for this user: disclaimer
    expect(tokenCalls[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r' })
    expect(JSON.parse(localStorage.getItem(TOKEN)).access_token).toBe('fresh')
  })

  it('logging out returns to the login screen and forgets the token', async () => {
    localStorage.setItem('muiso.mode', 'spotify')
    localStorage.setItem(TOKEN, JSON.stringify({ access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600e3 }))
    store.acknowledge('listener1')
    fakeSpotify()
    render(<App />)
    await screen.findByText('Build my playlist')
    fireEvent.click(screen.getByText('Log out'))
    expect(await screen.findByText('Log in with Spotify')).toBeTruthy()
    expect(localStorage.getItem(TOKEN)).toBeNull()
  })

  it('a rejected saved login falls back to the login screen with the error', async () => {
    localStorage.setItem('muiso.mode', 'spotify')
    localStorage.setItem(TOKEN, JSON.stringify({ access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600e3 }))
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { message: 'The access token expired' } })))
    render(<App />)
    expect(await screen.findByText(/access token expired/)).toBeTruthy()
    expect(screen.getByText('Log in with Spotify')).toBeTruthy()
  })
})

describe('FR-5 / FT-3: save to Spotify keeps the same tracks in the same order', () => {
  beforeEach(() => {
    localStorage.setItem(TOKEN, JSON.stringify({ access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600e3 }))
  })

  function recordCalls(fail = () => null) {
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const call = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null }
      calls.push(call)
      const failed = fail(call)
      if (failed) return json(failed, { error: { message: 'nope' } })
      if (call.url.endsWith('/v1/me')) return json(200, { id: 'listener1' })
      if (call.url.endsWith('/playlists')) return json(201, { id: 'pl1', external_urls: { spotify: 'https://open.spotify.com/playlist/pl1' } })
      return json(201, { snapshot_id: 's' })
    }))
    return calls
  }

  const added = (calls) => calls.filter((c) => /\/playlists\/pl1\/(items|tracks)$/.test(c.url) && c.method === 'POST')

  it('creates a private playlist and adds every track, in order', async () => {
    const calls = recordCalls()
    const ids = ['3', '1', '2', '1'] // order matters, and a repeat stays a repeat
    const pl = await spotify.savePlaylist('Muiso: Calm', 'desc', ids)
    expect(pl.external_urls.spotify).toMatch(/pl1/)
    expect(calls[0]).toMatchObject({ method: 'POST', body: { name: 'Muiso: Calm', public: false } })
    expect(added(calls).flatMap((c) => c.body.uris)).toEqual(ids.map((id) => `spotify:track:${id}`))
  })

  it('splits more than 100 tracks into ordered batches (Spotify takes 100 per call)', async () => {
    const calls = recordCalls()
    const ids = Array.from({ length: 230 }, (_, i) => `t${i}`)
    await spotify.savePlaylist('n', 'd', ids)
    const batches = added(calls)
    expect(batches.map((c) => c.body.uris.length)).toEqual([100, 100, 30])
    expect(batches.flatMap((c) => c.body.uris)).toEqual(ids.map((id) => `spotify:track:${id}`))
  })

  it('falls back to the older endpoints when the new ones are not available', async () => {
    const calls = recordCalls((c) => (c.url.endsWith('/me/playlists') || c.url.endsWith('/items') ? 404 : null))
    await spotify.savePlaylist('n', 'd', ['a', 'b'])
    expect(calls.some((c) => c.url.endsWith('/users/listener1/playlists'))).toBe(true)
    expect(calls.filter((c) => c.url.endsWith('/tracks')).flatMap((c) => c.body.uris)).toEqual(['spotify:track:a', 'spotify:track:b'])
  })

  it('the whole shown playlist is saved: every track, including ones looked up by title', async () => {
    const calls = recordCalls()
    const fetchMock = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, opts) => (String(url).includes('/search?')
      ? json(200, { tracks: { items: [{ id: 'found2' }] } })
      : fetchMock(url, opts)))
    const shown = [{ title: 'A', spotify_id: 'id1' }, { title: 'B', artist: 'X' }, { title: 'C', spotify_id: 'id3' }]
    await spotify.saveTracksAsPlaylist('n', 'd', shown)
    expect(added(calls).flatMap((c) => c.body.uris)).toEqual(['spotify:track:id1', 'spotify:track:found2', 'spotify:track:id3'])
  })

  it('if any track cannot be found, nothing is saved (never a shorter playlist) and the error names it', async () => {
    const calls = recordCalls()
    const fetchMock = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, opts) => (String(url).includes('/search?')
      ? json(200, { tracks: { items: [] } })
      : fetchMock(url, opts)))
    const shown = [{ title: 'A', spotify_id: 'id1' }, { title: 'Lost Song', artist: 'X' }]
    await expect(spotify.saveTracksAsPlaylist('n', 'd', shown)).rejects.toThrow(/1 of 2 tracks.*Lost Song.*nothing was saved/)
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])
    await expect(spotify.saveTracksAsPlaylist('n', 'd', [])).rejects.toThrow(/empty/)
  })

  it('a real failure is reported, not swallowed', async () => {
    recordCalls((c) => (c.url.endsWith('/items') ? 500 : null))
    await expect(spotify.savePlaylist('n', 'd', ['a'])).rejects.toThrow(/500/)
  })
})

describe('NFR-2: privacy', () => {
  it('requests only the scopes the features need', () => {
    expect([...SPOTIFY_SCOPES].sort()).toEqual(['playlist-modify-private', 'user-library-read', 'user-top-read'])
  })

  it('the login request asks Spotify for exactly those scopes, with PKCE and no secret', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign, origin: 'http://localhost' })
    await spotify.login()
    const url = new URL(assign.mock.calls[0][0])
    expect(url.searchParams.get('scope').split(' ').sort()).toEqual([...SPOTIFY_SCOPES].sort())
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.has('client_secret')).toBe(false)
  })

  it("one user's answers are not readable as another user's, and deleting one keeps the other", () => {
    store.saveSession('alice', { session_id: 'a1', pre_stress: 7 })
    store.saveSession('bob', { session_id: 'b1', pre_stress: 2 })
    expect(store.getSessions('alice').map((s) => s.session_id)).toEqual(['a1'])
    expect(store.getSessions('bob').map((s) => s.session_id)).toEqual(['b1'])
    store.clearUserData('alice')
    expect(store.getSessions('alice')).toEqual([])
    expect(store.getSessions('bob')).toHaveLength(1)
  })
})

describe('NFR-3: disclaimer before the first questionnaire', () => {
  it('cannot be skipped, and names professional help', async () => {
    render(<App />)
    fireEvent.click(await screen.findByText(/demo mode/))
    expect(screen.getAllByText(/not a clinical or diagnostic tool/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/988/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Continue' }).disabled).toBe(true)
    expect(screen.queryByText('Build my playlist')).toBeNull()
  })

  it('is shown once per user: after acknowledging, the next visit goes straight to the questionnaire', async () => {
    await demoToQuestionnaire()
    fireEvent.click(screen.getByText('Log out'))
    fireEvent.click(await screen.findByText(/demo mode/))
    expect(await screen.findByText('Build my playlist')).toBeTruthy()
    expect(screen.queryByText('Before you start')).toBeNull()
    expect(store.hasAcknowledged('someone-else')).toBe(false)
  })
})

// Records what the app sends to the local session service (pilot.db), and lets
// every other request (the catalog, lyric scores) behave as usual.
function watchPilot() {
  const sent = []
  const real = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const u = String(url)
    if (u.includes('/sessions')) {
      sent.push({ method: opts.method, path: new URL(u).pathname, body: opts.body ? JSON.parse(opts.body) : null })
      return json(opts.method === 'POST' ? 201 : 200, {})
    }
    return real(url, opts)
  }))
  return sent
}

describe('FT-1 / FT-2 postconditions: what is stored', () => {
  it('FT-1: the session and its items are sent to pilot.db, positions in order, with no track names or account', async () => {
    const sent = watchPilot()
    await demoToQuestionnaire()
    clickGrid(78, 52)
    answer({ distress: false })
    fireEvent.click(screen.getByLabelText(/Calm/))
    fireEvent.click(screen.getByText('Build my playlist'))
    await screen.findByText(/Your Calm playlist/)
    const post = sent.find((c) => c.method === 'POST')
    expect(post.path).toBe('/sessions')
    const [local] = store.getSessions('demo')
    expect(post.body).toMatchObject({ session_id: local.session_id, crisis_shown: false, goal: 'Calm', consent: null, condition: null, post_valence: null, pre_stress: local.pre_stress })
    expect(post.body.items.map((it) => it.position)).toEqual(local.items.map((_, i) => i))
    post.body.items.forEach((it) => expect(Object.keys(it).sort()).toEqual(['explanation', 'position', 'song_id']))
    expect(JSON.stringify(post.body)).not.toMatch(/demo|title|artist|elapsed_ms/)
    expect(local.elapsed_ms).toBeLessThanOrEqual(60000) // NFR-1 evidence, kept on this device
  })

  it('deleting a session, or all data, deletes it from pilot.db too', () => {
    const sent = watchPilot()
    store.saveSession('u', { session_id: 'a', items: [] })
    store.saveSession('u', { session_id: 'b', items: [] })
    store.deleteSession('u', 'a')
    store.clearUserData('u')
    expect(sent.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/sessions/a', '/sessions/b'])
  })

  it('FT-1: the session and its playlist items are stored, positions in order, each with an explanation', async () => {
    await demoToQuestionnaire()
    clickGrid(78, 52) // about (-0.4, +0.6)
    answer({ distress: false })
    fireEvent.click(screen.getByLabelText(/Calm/))
    fireEvent.click(screen.getByText('Build my playlist'))
    await screen.findByText(/Your Calm playlist/)
    const [s] = store.getSessions('demo')
    expect(s).toMatchObject({ goal: 'Calm', crisis_shown: false })
    expect(s.pre_valence).toBeCloseTo(-0.4, 1)
    expect(s.pre_arousal).toBeCloseTo(0.6, 1)
    expect(s.items.length).toBe(document.querySelectorAll('ol li').length)
    expect(s.items.map((it) => it.position)).toEqual(s.items.map((_, i) => i))
    s.items.forEach((it) => expect(it.explanation.trim()).not.toBe(''))
    // Spec section 5: never store lyric text.
    expect(JSON.stringify(s)).not.toMatch(/"lyrics?"\s*:/)
  })

  it('FT-2: nothing is stored while the crisis screen is up; returning records crisis_shown with no items', async () => {
    await demoToQuestionnaire()
    clickGrid(50, 30)
    answer({ distress: true })
    fireEvent.click(screen.getByLabelText(/Calm/))
    fireEvent.click(screen.getByText('Build my playlist'))
    await screen.findByRole('alert')
    expect(store.getSessions('demo')).toEqual([])
    fireEvent.click(screen.getByText('Return to questionnaire'))
    const [s] = store.getSessions('demo')
    expect(s).toMatchObject({ crisis_shown: true, items: [] })
  })

  it('FT-2: continuing from the crisis screen stores the playlist with crisis_shown = true', async () => {
    await demoToQuestionnaire()
    clickGrid(50, 30)
    answer({ distress: true })
    fireEvent.click(screen.getByLabelText(/Calm/))
    fireEvent.click(screen.getByText('Build my playlist'))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByText('Continue to my playlist'))
    await screen.findByText(/Your Calm playlist/)
    const [s] = store.getSessions('demo')
    expect(s.crisis_shown).toBe(true)
    expect(s.items.length).toBeGreaterThan(0)
  })
})
