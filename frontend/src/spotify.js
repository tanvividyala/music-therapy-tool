// FR-1 (login, stays signed in) and FR-5 (save playlist).
// Uses the Authorization Code + PKCE flow, so no client secret lives in the
// browser. Tokens sit in localStorage so the user stays signed in across
// browser restarts until they log out.
import { SPOTIFY_CLIENT_ID, SPOTIFY_SCOPES } from './config.js'
import { AUDIO_FEATURES, intensity } from './logic/mood.js'

const TOKEN_KEY = 'muiso.spotify.token'
const VERIFIER_KEY = 'muiso.spotify.verifier'
const API = 'https://api.spotify.com/v1'

export const redirectUri = () => window.location.origin + import.meta.env.BASE_URL
export const spotifyConfigured = () => Boolean(SPOTIFY_CLIENT_ID)

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)))
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  localStorage.setItem(VERIFIER_KEY, verifier)
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SPOTIFY_SCOPES.join(' '), // NFR-2: minimal scopes only
  })
  window.location.assign(`https://accounts.spotify.com/authorize?${params}`)
}

/** Pull Spotify's own explanation out of an error response. The Web API sends
 * JSON ({error: {message}}), the token endpoint sends {error_description}, and
 * some 403s (e.g. user not on the dev-mode allowlist) are plain text. */
async function spotifyErrorDetail(res) {
  const text = (await res.text().catch(() => '')).trim()
  if (!text) return ''
  try {
    const j = JSON.parse(text)
    return j.error?.message || j.error_description || (typeof j.error === 'string' ? j.error : '') || text
  } catch {
    return text.slice(0, 300)
  }
}

async function tokenRequest(body) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: SPOTIFY_CLIENT_ID, ...body }),
  })
  if (!res.ok) {
    const detail = await spotifyErrorDetail(res)
    throw new Error(`Spotify token error ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  const t = await res.json()
  const prev = JSON.parse(localStorage.getItem(TOKEN_KEY) || '{}')
  const token = {
    access_token: t.access_token,
    refresh_token: t.refresh_token || prev.refresh_token,
    expires_at: Date.now() + (t.expires_in - 60) * 1000,
    // Refreshes may omit scope; keep what was granted at login.
    scope: t.scope ?? prev.scope ?? null,
  }
  localStorage.setItem(TOKEN_KEY, JSON.stringify(token))
  return token
}

/** Call once on page load. Finishes a login redirect if there is one. */
export async function handleRedirect() {
  const url = new URL(window.location.href)
  const code = url.searchParams.get('code')
  const error = url.searchParams.get('error')
  if (!code && !error) return null
  window.history.replaceState({}, '', url.pathname)
  if (error) throw new Error(`Spotify login cancelled (${error})`)
  const verifier = localStorage.getItem(VERIFIER_KEY)
  localStorage.removeItem(VERIFIER_KEY)
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier })
}

export function hasToken() {
  return Boolean(localStorage.getItem(TOKEN_KEY))
}

async function accessToken() {
  const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null')
  if (!t) throw new Error('Not logged in')
  if (Date.now() < t.expires_at) return t.access_token
  return (await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).access_token
}

export function logout() {
  localStorage.removeItem(TOKEN_KEY)
  explorer = null
}

// ---------- Rate limits ----------
// A 429 with a short Retry-After is waited out and retried once; any other
// 429 fails that one request like any other error. Muiso never blocks
// Spotify calls ahead of time, so there is no pause and no warning banner.
const SHORT_WAIT_S = 5

// Clear any pause saved by the old quota guard so it can't block requests.
for (const k of Object.keys(localStorage)) if (k.startsWith('muiso.spotify.pausedUntil')) localStorage.removeItem(k)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Repeat GETs in one page load (search pages, albums, artists) are answered
// from memory: rebuilding a playlist or re-picking an artist costs nothing.
// The user's own /me data is not cached, and failures are never cached.
const getCache = new Map()

async function api(path, opts = {}) {
  const cacheable = !opts.method && !path.startsWith('/me')
  if (cacheable && getCache.has(path)) return getCache.get(path)
  const job = request(path, opts)
  if (cacheable) {
    getCache.set(path, job)
    job.catch(() => getCache.delete(path))
  }
  return job
}

async function request(path, opts, retried = false) {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...opts.headers },
  })
  if (res.status === 429 && !retried) {
    const wait = Number(res.headers.get('Retry-After'))
    if (Number.isFinite(wait) && wait <= SHORT_WAIT_S) {
      await sleep(wait * 1000)
      return request(path, opts, true)
    }
  }
  if (!res.ok) {
    const detail = await spotifyErrorDetail(res)
    const err = new Error(`Spotify API ${res.status} on ${path}${detail ? `: ${detail}` : ''}`)
    err.status = res.status
    throw err
  }
  return res.status === 204 ? null : res.json()
}

export const getMe = () => api('/me')

/** The artist fields the questionnaire's picker needs. */
const artistCard = (a) => ({ id: a.id, name: a.name, image: a.images?.at(-1)?.url || a.images?.[0]?.url || null, genres: a.genres || [] })

/** Questionnaire step 6: pre-fill genres and artists from the user's top artists
 * (recent and longer-term listening, recent first). */
export async function topArtistsAndGenres() {
  const lists = await Promise.all(['short_term', 'medium_term'].map((r) =>
    api(`/me/top/artists?limit=20&time_range=${r}`).catch(() => ({ items: [] }))))
  const byId = new Map()
  const counts = {}
  lists.forEach((l) => (l.items || []).forEach((a, rank) => {
    if (!byId.has(a.id)) byId.set(a.id, artistCard(a))
    for (const g of a.genres || []) counts[g] = (counts[g] || 0) + (1 - rank / 40)
  }))
  const genres = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 12)
  return { artists: [...byId.values()].slice(0, 20), genres }
}

/** Questionnaire step 6: artist search box. */
export async function findArtists(q, limit = 8) {
  if (!q.trim()) return []
  return (await searchArtists(q.trim(), limit)).map(artistCard)
}

const similarCache = new Map()

/**
 * Artists like this one, for the questionnaire's suggestions and the "similar
 * artists" search round. Spotify's related-artists and several-artists
 * endpoints answer 403 to development-mode apps, so they are not called.
 * Instead: artists credited on this artist's tracks (features and
 * collaborations, one search), then artists in its genres (one search).
 * artist: { id, name, genres }. Returns artist cards, never the artist itself.
 * Empty results are not cached, so a failed lookup is retried later.
 */
export async function similarArtists(artist, limit = 8) {
  if (!artist?.id) return []
  if (similarCache.has(artist.id)) return similarCache.get(artist.id)
  const job = (async () => {
    const out = new Map()
    const add = (a) => { if (a?.id && a.id !== artist.id && !out.has(a.id)) out.set(a.id, a) }
    const tracks = (await searchTracks(`artist:"${artist.name}"`, 10)).filter((t) => t.artists?.some((x) => x.id === artist.id))
    const counts = {}
    for (const t of tracks) for (const x of t.artists || []) if (x.id !== artist.id) counts[x.id] = (counts[x.id] || 0) + 1
    const byCount = Object.keys(counts).sort((x, y) => counts[y] - counts[x])
    for (const id of byCount) add(tracks.flatMap((t) => t.artists || []).find((x) => x.id === id))
    const g = artist.genres?.[0]
    if (out.size < limit && g) (await searchArtists(`genre:"${g}"`, 10)).forEach(add)
    return [...out.values()].slice(0, limit).map(artistCard)
  })()
  similarCache.set(artist.id, job)
  job.then((xs) => { if (!xs.length) similarCache.delete(artist.id) }, () => similarCache.delete(artist.id))
  return job
}

/** Find a Spotify track ID for a catalog song (catalog has no spotify_id yet). */
export async function resolveTrack(song) {
  if (song.spotify_id) return song.spotify_id
  const q = encodeURIComponent(`track:${song.title} artist:${song.artist}`)
  const data = await api(`/search?type=track&limit=1&q=${q}`)
  return data.tracks.items[0]?.id || null
}

/** FR-5: create a private playlist with the same tracks in the same order. */
export async function savePlaylist(name, description, trackIds) {
  const body = JSON.stringify({ name, description, public: false })
  let playlist
  try {
    playlist = await api('/me/playlists', { method: 'POST', body })
  } catch (e) {
    if (e.status !== 404 && e.status !== 405) throw e
    const me = await getMe()
    playlist = await api(`/users/${me.id}/playlists`, { method: 'POST', body })
  }
  const uris = trackIds.map((id) => `spotify:track:${id}`)
  for (let i = 0; i < uris.length; i += 100) {
    const chunk = JSON.stringify({ uris: uris.slice(i, i + 100) })
    try {
      await api(`/playlists/${playlist.id}/items`, { method: 'POST', body: chunk })
    } catch (e) {
      if (e.status !== 404 && e.status !== 405) throw e
      await api(`/playlists/${playlist.id}/tracks`, { method: 'POST', body: chunk })
    }
  }
  return playlist
}

/** FR-5 / FT-3: save these tracks as a playlist, all of them in this order, or
 * nothing. If any track can't be found on Spotify, no playlist is created (a
 * shorter playlist would not be the one the user was shown); the error names
 * the tracks. Returns the created playlist. */
export async function saveTracksAsPlaylist(name, description, tracks) {
  if (!tracks.length) throw new Error('The playlist is empty')
  const ids = await Promise.all(tracks.map((t) => t.spotify_id || resolveTrack(t).catch(() => null)))
  const missing = tracks.filter((_, i) => !ids[i]).map((t) => t.title)
  if (missing.length) {
    const err = new Error(`${missing.length} of ${tracks.length} tracks could not be found on Spotify (${missing.join(', ')}), so nothing was saved`)
    err.missing = missing
    throw err
  }
  return savePlaylist(name, description, ids)
}

// ---------- Listening history (FR-3: songs the user knows, scored live) ----------

const RECCOBEATS = 'https://api.reccobeats.com/v1/audio-features'
const BPM_RANGE = [40, 220] // same sanity range as the catalog notebook

/** Album cover closest to 128px wide, for small thumbnails. */
function coverOf(track) {
  const imgs = track.album?.images || []
  if (!imgs.length) return null
  return [...imgs].sort((a, b) => Math.abs((a.width || 0) - 128) - Math.abs((b.width || 0) - 128))[0].url
}

/** FR-3 album art: Spotify ID and cover for a song (catalog songs carry spotify_id). */
export async function trackInfo(song) {
  if (song.spotify_id && song.image) return { id: song.spotify_id, image: song.image }
  if (song.spotify_id) {
    try {
      const t = await api(`/tracks/${song.spotify_id}`)
      return { id: t.id, image: coverOf(t) }
    } catch {
      // fall through to search
    }
  }
  const q = encodeURIComponent(`track:${song.title} artist:${song.artist}`)
  const data = await api(`/search?type=track&limit=1&q=${q}`)
  const t = data.tracks.items[0]
  return t ? { id: t.id, image: coverOf(t) } : { id: null, image: null }
}

async function searchTracks(q, limit = 10, offset = 0) {
  try {
    const data = await api(`/search?type=track&limit=${limit}&offset=${offset}&q=${encodeURIComponent(q)}`)
    return data.tracks?.items || []
  } catch {
    return [] // one failed search should not sink the whole pool
  }
}

async function searchArtists(q, limit = 10) {
  try {
    const data = await api(`/search?type=artist&limit=${limit}&q=${encodeURIComponent(q)}`)
    return data.artists?.items || []
  } catch {
    return []
  }
}

/** ReccoBeats audio features by Spotify ID, 40 per request. Sends track IDs only. */
async function audioFeatures(ids) {
  const out = {}
  const batches = []
  for (let i = 0; i < ids.length; i += 40) batches.push(ids.slice(i, i + 40))
  // A few batches at a time: a whole Liked Songs library is dozens of batches.
  await limited(batches.map((batch) => async () => {
    try {
      const res = await fetch(`${RECCOBEATS}?ids=${batch.join(',')}`)
      if (!res.ok) return
      for (const it of (await res.json()).content || []) {
        const sid = (it.href || '').split('/track/')[1]
        if (sid) out[sid] = it
      }
    } catch {
      // network hiccup: these tracks just go unscored (counted as noFeatures)
    }
  }), 3)
  return out
}

// FR-3: how many Liked Songs to read, most recently saved first. 20 pages of
// 50 keeps the fetch, the ReccoBeats lookups and the Spotify quota in budget.
const LIBRARY_MAX = 500

/**
 * The user's Liked Songs (user-library-read), newest first, up to LIBRARY_MAX.
 * Returns { tracks, total, denied }; denied = this login lacks the scope (403),
 * so the user needs to log in again to grant it.
 */
async function likedSongs(max = LIBRARY_MAX) {
  let first
  try {
    first = await api('/me/tracks?limit=50&offset=0')
  } catch (e) {
    return { tracks: [], total: 0, denied: e.status === 401 || e.status === 403 }
  }
  const total = first.total || 0
  const offsets = []
  for (let o = 50; o < Math.min(total, max); o += 50) offsets.push(o)
  const pages = await limited(offsets.map((o) => () =>
    api(`/me/tracks?limit=50&offset=${o}`).then((r) => r.items || []).catch(() => [])))
  const tracks = [first.items || [], ...pages].flat().map((it) => it.track).filter((t) => t && !t.is_local)
  return { tracks, total, denied: false }
}

/** Run async jobs a few at a time so Spotify doesn't rate-limit the burst. */
async function limited(jobs, size = 6) {
  const out = []
  for (let i = 0; i < jobs.length; i += size) out.push(...(await Promise.all(jobs.slice(i, i + size).map((j) => j()))))
  return out
}

/** Genres weighted by how many of the user's top artists carry them, across time ranges. */
async function genreProfile() {
  const ranges = ['short_term', 'medium_term', 'long_term']
  const lists = await Promise.all(ranges.map((r) => api(`/me/top/artists?limit=50&time_range=${r}`).catch(() => ({ items: [] }))))
  const artists = new Map()
  const weight = {}
  const artistWeight = {}
  lists.forEach((l, ri) => (l.items || []).forEach((a, rank) => {
    artists.set(a.id, a)
    // Recent listening and higher-ranked artists count a little more.
    const w = (ri === 0 ? 1.5 : 1) * (1 - rank / 100)
    artistWeight[a.id] = (artistWeight[a.id] || 0) + w
    for (const g of a.genres || []) weight[g] = (weight[g] || 0) + w
  }))
  const genres = Object.keys(weight).sort((x, y) => weight[y] - weight[x])
  const ranked = [...artists.values()].sort((x, y) => artistWeight[y.id] - artistWeight[x.id])
  return { artists: ranked, genres }
}

/** An artist's own albums and singles, as tracks with their album attached. */
async function discography(artist, maxAlbums = 3) {
  try {
    const albums = (await api(`/artists/${artist.id}/albums?include_groups=album,single&limit=10`)).items || []
    const lists = await limited(albums.slice(0, maxAlbums).map((al) => () =>
      api(`/albums/${al.id}/tracks?limit=50`).then((r) => (r.items || []).map((t) => ({ ...t, album: al }))).catch(() => [])))
    return lists.flat()
  } catch {
    // Endpoint unavailable: dig deeper into search results instead.
    const pages = await limited([20].map((offset) => () => searchTracks(`artist:"${artist.name}"`, 10, offset)))
    return pages.flat().filter((t) => t.artists?.some((x) => x.id === artist.id))
  }
}

let explorer = null
let explorerKey = ''

// Variety: each new explorer samples a different slice of search results and
// of the user's artist list, so repeat sessions don't start from the same pool.
const pick = (list, n) => [...list].sort(() => Math.random() - 0.5).slice(0, n)
const jitter = (offsets) => { const shift = 10 * Math.floor(Math.random() * 3); return offsets.map((o) => o + shift) }

/**
 * FR-3: finds songs from the user's own listening and taste, in rounds, so the
 * playlist builder can ask for more until the user's music covers the mood path.
 * Rounds: top tracks (3 time ranges) and Liked Songs -> more by favourite artists -> their genres
 * -> favourite artists' discographies -> deeper genre pages -> more artists.
 * source: 'top' | 'saved' | 'artist' | 'similar' | 'genre'. 'top' and 'saved' are the
 * user's own tracks; the rest come from Spotify search and may be songs they
 * have never played.
 * Uses user-top-read, user-library-read (read only), search and public catalog
 * endpoints (NFR-2). Sends only track IDs to ReccoBeats.
 *
 * state.stats counts what was found and why tracks were dropped, so the actual
 * usable count can be reported (spec section 5):
 *   library   { read, total, denied } Liked Songs read / in the library / scope missing
 *   considered  new tracks looked at, by source
 *   capped      skipped by the per-artist cap
 *   noFeatures  ReccoBeats had no audio features (by source)
 *   badBpm      tempo missing or outside BPM_RANGE
 *   noMood      mood model could not score the features
 *   kept        scored and added to the pool, by source
 *
 * explorer.start() runs the first rounds; explorer.more() runs the next round
 * and returns its new songs, or null when there is nothing left to search.
 *
 * scoreMood(features) -> [valence, arousal] or null: the learned mood model
 * (mood.js estimateMood with the catalog's exported coefficients). features are
 * the ReccoBeats audio features plus the song's genre.
 *
 * chosen.artists = artists the user picked in the questionnaire ({ id, name, genres });
 * they are searched first. chosen.similar = also search artists like them
 * (source 'similar', with similarTo naming the artist they resemble).
 */
export function tasteExplorer(scoreMood, chosenGenres = [], { artists: chosenArtists = [], similar = false } = {}) {
  const key = [chosenGenres.map((g) => g.toLowerCase()).join('|'), chosenArtists.map((a) => a.id || a.name).join('|'), similar].join('#')
  if (explorer && explorerKey === key) return explorer
  explorerKey = key
  const pickedIds = new Set(chosenArtists.map((a) => a.id).filter(Boolean))

  const found = new Set() // spotify ids already looked at
  const perArtist = {}
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1 }
  const stats = { library: { read: 0, total: 0, denied: false }, considered: {}, capped: 0, noFeatures: {}, badBpm: 0, noMood: 0, kept: {} }
  const state = { songs: [], taste: { artists: [], genres: [] }, rounds: 0, stats }
  let profile = null
  let genres = []
  let started = null

  // Score a batch of new tracks and add the ones with usable audio features.
  async function score(items) {
    const fresh = []
    for (const { track, source, genre, cap, similarTo } of items) {
      if (!track?.id || found.has(track.id)) continue
      bump(stats.considered, source)
      const lead = track.artists?.[0]?.id
      if ((perArtist[lead] || 0) >= cap) { stats.capped++; continue }
      perArtist[lead] = (perArtist[lead] || 0) + 1
      found.add(track.id)
      fresh.push({ track, source, genre, similarTo })
    }
    const features = await audioFeatures(fresh.map((x) => x.track.id))
    const artistGenre = Object.fromEntries((profile?.artists || []).map((a) => [a.id, a.genres?.[0] || '']))
    const songs = []
    for (const { track, source, genre, similarTo } of fresh) {
      const f = features[track.id]
      if (!f) { bump(stats.noFeatures, source); continue }
      const songGenre = genre || artistGenre[track.artists?.[0]?.id] || ''
      // Kept so lyric scores can be folded in later (mood model, FR-3).
      const audio = Object.fromEntries(AUDIO_FEATURES.map((k) => [k, f[k]]))
      const mood = scoreMood({ ...audio, genre: songGenre })
      if (f.tempo == null || f.tempo < BPM_RANGE[0] || f.tempo > BPM_RANGE[1]) { stats.badBpm++; continue }
      if (!mood) { stats.noMood++; continue }
      bump(stats.kept, source)
      songs.push({
        song_id: `spotify:${track.id}`,
        spotify_id: track.id,
        title: track.name,
        artist: (track.artists || []).map((a) => a.name).join(', '),
        genre: songGenre,
        bpm: f.tempo,
        duration_min: track.duration_ms / 60000,
        lyric_valence: null,
        instrumental: f.instrumentalness != null && f.instrumentalness > 0.5,
        intensity: intensity(f), // soft/loud texture tag
        features: audio,
        mood,
        valence: mood[0],
        arousal: mood[1],
        est_arousal: mood[1],
        image: coverOf(track),
        source,
        ...(source === 'artist' && track.artists?.some((a) => pickedIds.has(a.id)) ? { picked: true } : {}),
        ...(similarTo ? { similarTo } : {}),
      })
    }
    state.songs.push(...songs)
    state.rounds++
    return songs
  }

  const byArtist = (list, offsets, cap) => limited(list.flatMap((a) => offsets.map((offset) => () =>
    searchTracks(`artist:"${a.name}"`, 10, offset).then((ts) => ts.filter((t) => t.artists?.some((x) => x.id === a.id))))))
    .then((lists) => lists.flat().map((track) => ({ track, source: 'artist', genre: '', cap })))

  const byGenre = (offsets) => limited(genres.flatMap((g) => jitter(offsets).map((offset) => () =>
    searchTracks(`genre:"${g}"`, 10, offset).then((ts) => ts.map((track) => ({ track, source: 'genre', genre: g, cap: 3 }))))))
    .then((lists) => lists.flat())

  // Artists like the ones the user picked (they are first in profile.artists).
  const bySimilar = async () => {
    const seeds = chosenArtists.slice(0, 3)
    const known = new Set(profile.artists.map((a) => a.id))
    const lists = await limited(seeds.map((a) => () => similarArtists(a).then((xs) =>
      xs.filter((x) => !known.has(x.id)).slice(0, 3).map((x) => [x, a.name]))), 3)
    const fans = lists.flat()
    const tracks = await limited(fans.map(([x, like]) => () => searchTracks(`artist:"${x.name}"`).then((ts) =>
      ts.filter((t) => t.artists?.some((y) => y.id === x.id)).map((track) => ({ track, source: 'similar', genre: x.genres?.[0] || '', cap: 3, similarTo: like })))))
    return score(tracks.flat())
  }

  const rounds = [
    // 2. More by favourite artists: the ones they picked, their top few, and a
    // different handful from further down each session.
    async () => {
      const lead = profile.artists.slice(0, Math.max(6, chosenArtists.length))
      return score(await byArtist([...lead, ...pick(profile.artists.slice(lead.length, 40), 4)], [0], 4))
    },
    // 2b. Artists similar to the ones they picked.
    ...(similar && chosenArtists.length ? [bySimilar] : []),
    // 3. Their genres, including artists in those genres they don't already play.
    async () => {
      const favourite = new Set(profile.artists.map((a) => a.id))
      const tracks = await byGenre([0])
      const newArtists = (await limited(genres.map((g) => () => searchArtists(`genre:"${g}"`).then((as) =>
        pick(as.filter((a) => !favourite.has(a.id)), 2).map((a) => [a, g]))))).flat()
      const theirs = await limited(newArtists.map(([a, g]) => () => searchTracks(`artist:"${a.name}"`).then((ts) =>
        ts.filter((t) => t.artists?.some((x) => x.id === a.id)).map((track) => ({ track, source: 'genre', genre: g, cap: 3 })))))
      return score([...tracks, ...theirs.flat()])
    },
    // 4. Favourite artists' discographies (albums and singles).
    async () => {
      const lists = await limited([...profile.artists.slice(0, 3), ...pick(profile.artists.slice(3, 25), 2)].map((a) => () => discography(a)), 3)
      return score(lists.flat().map((track) => ({ track, source: 'artist', genre: '', cap: 12 })))
    },
    // 5. Deeper genre pages.
    async () => score(await byGenre([10])),
    // 6. Further down the favourite-artist list.
    async () => score(await byArtist(pick(profile.artists.slice(10, 40), 6), [0], 3)),
  ]
  let next = 0

  state.start = () => {
    started ||= (async () => {
      const [tops, p, liked] = await Promise.all([
        Promise.all(['short_term', 'medium_term', 'long_term'].map((r) =>
          api(`/me/top/tracks?limit=50&time_range=${r}`).catch(() => ({ items: [] })))),
        genreProfile(),
        likedSongs(),
      ])
      stats.library = { read: liked.tracks.length, total: liked.total, denied: liked.denied }
      // Artists the user picked lead the list (they may not be top artists).
      const chosenFull = chosenArtists.filter((a) => a.id).map((a) => p.artists.find((x) => x.id === a.id) || { genres: [], ...a })
      profile = { ...p, artists: [...chosenFull, ...p.artists.filter((a) => !pickedIds.has(a.id))] }
      // The user's own words win; Spotify's profile fills up to six genres.
      genres = [...new Set([...chosenGenres.map((g) => g.toLowerCase()), ...p.genres])].slice(0, 4)
      state.taste = { artists: profile.artists.map((a) => a.name), genres }
      // 1. Their top tracks, at most 8 per artist so one favourite can't fill the
      // pool, then their Liked Songs (a track in both stays 'top'). Liked Songs
      // get a looser cap: a library is wider than a top-50 list, and calm songs
      // the user saved but rarely replays live here.
      await score(tops.flatMap((t) => t.items || []).map((track) => ({ track, source: 'top', genre: '', cap: 8 })))
      await score(liked.tracks.map((track) => ({ track, source: 'saved', genre: '', cap: 20 })))
      await state.more() // and more by their favourite artists
      return state
    })()
    return started
  }

  state.more = async () => {
    if (next >= rounds.length) return null
    return rounds[next++]()
  }

  explorer = state
  return state
}
