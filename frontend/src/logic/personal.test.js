// FR-3: learned mood model in the browser (mirror of tests/test_mood_model.py) and
// playlists built from the user's own Spotify listening.
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../config.js'
import { dedupeSongs, generatePlaylist, inListening, withLyrics } from './api.js'
import { MOCK_CATALOG } from './mockCatalog.js'
import { chooseModel, estimateMood, featureRow, genreBucket, intensity } from './mood.js'
import { distance, explain, orderPlaylist } from './planner.js'
import { artistMatch, genreMatch } from './scoring.js'

const QUIET_ACOUSTIC_MINOR = { energy: 0.15, valence: 0.2, acousticness: 0.9, loudness: -22, mode: 0 }
const LOUD_BRIGHT_MAJOR = { energy: 0.9, valence: 0.85, acousticness: 0.05, loudness: -4, mode: 1 }

// A toy exported model (same shape as catalog.json meta.mood_model): valence
// follows audio valence plus Claude's lyric valence, arousal follows energy.
const GENRES = ['rock', 'indie']
const COLUMNS = Object.keys(featureRow({}, GENRES))
const weights = (w) => COLUMNS.map((c) => w[c] ?? 0)
const TOY = {
  kind: 'ridge', columns: COLUMNS, genres: GENRES,
  coef: [weights({ audio_valence: 1, llm_valence: 1 }), weights({ audio_energy: 1 })],
  intercept: [0, 0], raw_mean: [0, 0], raw_std: [1, 1], center: [0, 0], spread: 0.45,
}

describe('estimateMood mirrors src/tmr/mood_model.py', () => {
  it('stays in range, follows its inputs, and needs audio features and a model', () => {
    for (const s of [QUIET_ACOUSTIC_MINOR, LOUD_BRIGHT_MAJOR]) {
      const [v, a] = estimateMood(s, TOY)
      expect(Math.abs(v)).toBeLessThanOrEqual(1)
      expect(Math.abs(a)).toBeLessThanOrEqual(1)
    }
    expect(estimateMood(LOUD_BRIGHT_MAJOR, TOY)[1]).toBeGreaterThan(estimateMood(QUIET_ACOUSTIC_MINOR, TOY)[1])
    const sad = { ...LOUD_BRIGHT_MAJOR, llm_valence: -0.8, llm_arousal: 0 }
    expect(estimateMood(sad, TOY)[0]).toBeLessThan(estimateMood(LOUD_BRIGHT_MAJOR, TOY)[0])
    expect(estimateMood({ energy: 0.5 }, null)).toBeNull()
    expect(estimateMood({ valence: 0.5 }, TOY)).toBeNull()
  })

  it('matches the Python model on a worked example (same numbers as test_mood_model.py)', () => {
    const [v, a] = estimateMood(LOUD_BRIGHT_MAJOR, TOY)
    expect(v).toBeCloseTo(0.85 * 0.45, 6)
    expect(a).toBeCloseTo(0.9 * 0.45, 6)
    const [v2] = estimateMood({ ...LOUD_BRIGHT_MAJOR, llm_valence: -0.8, llm_arousal: 0 }, TOY)
    expect(v2).toBeCloseTo((0.85 - 0.8) * 0.45, 6)
  })

  it('half-present lyric scores count as missing, and genres bucket like Python', () => {
    expect(featureRow({ llm_valence: 0.5 }, GENRES).has_llm).toBe(0)
    expect(genreBucket('Indie Rock', GENRES)).toBe('rock') // most common genre listed first wins
    expect(genreBucket('', [...GENRES, 'unknown'])).toBe('unknown')
    expect(genreBucket('k-pop', GENRES)).toBe('other')
  })
})

// A listening history spread over the whole mood grid, 3.5 min a track. Its
// lyrics count as already classified, since playlists leave unclassified songs
// out; unscored() strips that for the live-lyrics tests.
function history() {
  const songs = []
  let n = 0
  for (let v = -0.9; v <= 0.9; v += 0.3) {
    for (let a = -0.9; a <= 0.9; a += 0.3) {
      const source = n % 2 ? 'artist' : 'top'
      const mood = [Math.round(v * 100) / 100, Math.round(a * 100) / 100]
      songs.push({
        song_id: `spotify:t${n}`, spotify_id: `t${n}`, title: `Track ${n}`, artist: 'Someone', genre: 'indie pop',
        bpm: 80, duration_min: 3.5, lyric_valence: 0, lyricsChecked: true, lyricStatus: 'scored', instrumental: false, mood, valence: mood[0], arousal: mood[1], source,
      })
      n++
    }
  }
  return songs
}

const unscored = (songs) => songs.map((s) => ({ ...s, lyric_valence: null, lyricsChecked: false, lyricStatus: undefined }))

const calm = (familiarity) => ({
  mood: ROUTES.Calm.start, goal: 'Calm', length: 30, genres: [],
  texture: { lyrics: '', loudness: '', familiarity },
})

describe('FR-3 playlists from the user\'s listening', () => {
  it('builds the whole playlist from the user\'s songs when they cover the path', async () => {
    const res = await generatePlaylist(calm(''), { personal: history() })
    expect(res.fromYou).toBe(res.playlist.length)
    const total = res.playlist.reduce((s, t) => s + t.duration_min, 0)
    expect(Math.abs(total - 30)).toBeLessThanOrEqual(3)
  })

  it('familiar leads with top tracks; new never uses them', async () => {
    const fam = await generatePlaylist(calm('familiar'), { personal: history() })
    expect(fam.playlist.filter((t) => t.source === 'top').length).toBeGreaterThan(0)
    const fresh = await generatePlaylist(calm('new'), { personal: history() })
    expect(fresh.playlist.some((t) => t.source === 'top')).toBe(false)
  })

  it('falls back to the catalog with no listening history', async () => {
    const res = await generatePlaylist(calm(''), { personal: [] })
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(res.fromYou).toBe(0)
  })

  it('soft picks quieter songs than loud (texture tag)', async () => {
    const tagged = history().map((s) => ({ ...s, intensity: s.arousal }))
    const run = (loudness) => generatePlaylist({ ...calm(''), texture: { lyrics: '', loudness, familiarity: '' } }, { personal: tagged })
    const avg = (p) => p.reduce((s, t) => s + intensity(t), 0) / p.length
    const soft = await run('soft')
    const loud = await run('loud')
    expect(avg(soft.playlist)).toBeLessThan(avg(loud.playlist))
    expect(soft.playlist.every((t) => intensity(t) <= 0.1)).toBe(true)
  })

  it('live lyric scores reshape mood and drop self-harm themes', () => {
    const mood = estimateMood(LOUD_BRIGHT_MAJOR, TOY)
    const song = { spotify_id: 'a', source: 'top', genre: 'indie', features: LOUD_BRIGHT_MAJOR, mood, valence: mood[0], arousal: mood[1] }
    const scored = { status: 'scored', lyric_valence: -0.6, lyric_arousal: -0.2, llm_valence: -0.8, llm_arousal: -0.3, lyric_theme: 'missing someone', mood_tags: ['lonely', 'wistful'], flags: '' }
    const [sad] = withLyrics([song], { a: scored }, TOY)
    expect(sad.valence).toBeLessThan(song.valence)
    expect(sad.mood).toEqual([sad.valence, sad.arousal])
    expect([sad.lyric_valence, sad.llm_valence, sad.lyric_theme]).toEqual([-0.6, -0.8, 'missing someone'])
    expect(sad.mood_tags).toEqual(['lonely', 'wistful'])
    const [noModel] = withLyrics([song], { a: scored }, null) // mock catalog: lyrics kept, mood unchanged
    expect(noModel.valence).toBe(song.valence)
    expect(withLyrics([song], { a: { ...scored, flags: 'self_harm' } }, TOY)).toEqual([])
  })

  it('falls back to the ridge without Claude when Claude did not score the lyrics', () => {
    // Fallback model: same as TOY minus Claude's columns; valence follows lyric valence.
    const cols = COLUMNS.filter((c) => !['has_llm', 'llm_valence', 'llm_arousal'].includes(c))
    const NO_LLM = { ...TOY, columns: cols, coef: [cols.map((c) => (c === 'lyric_valence' ? 1 : 0)), cols.map(() => 0)] }
    const lyricsOnly = { ...LOUD_BRIGHT_MAJOR, lyric_valence: -0.6, lyric_arousal: 0.1 }
    expect(chooseModel(lyricsOnly, TOY, NO_LLM)).toBe(NO_LLM)
    expect(chooseModel({ ...lyricsOnly, llm_valence: -0.8, llm_arousal: 0 }, TOY, NO_LLM)).toBe(TOY)
    expect(chooseModel(LOUD_BRIGHT_MAJOR, TOY, NO_LLM)).toBe(TOY) // instrumental
    expect(chooseModel(lyricsOnly, TOY, null)).toBe(TOY)

    const mood = estimateMood(LOUD_BRIGHT_MAJOR, TOY)
    const song = { spotify_id: 'a', source: 'top', genre: 'indie', features: LOUD_BRIGHT_MAJOR, mood, valence: mood[0], arousal: mood[1] }
    const classifierOnly = { status: 'scored', lyric_valence: -0.6, lyric_arousal: 0.1, flags: '', llm_missing: true }
    const [out] = withLyrics([song], { a: classifierOnly }, TOY, NO_LLM)
    expect(out.valence).toBeCloseTo(-0.6 * 0.45)
  })

  it('asks for lyric scores and keeps working when the service is offline', async () => {
    let asked = 0
    const res = await generatePlaylist(calm(''), { personal: unscored(history()), scoreLyrics: async (songs) => { asked = songs.length; return {} } })
    expect(asked).toBeGreaterThan(0)
    expect(asked).toBeLessThanOrEqual(40)
    expect(res.lyrics.offline).toBe(true)
    expect(res.playlist.length).toBeGreaterThan(0)
  })

  it('keeps searching the user\'s listening until it reaches the goal mood', async () => {
    const all = history()
    const tense = all.filter((s) => s.arousal > 0.2) // can't reach a calm ending
    const calmOnes = all.filter((s) => s.arousal <= 0.2)
    let calls = 0
    const expand = async () => (++calls === 1 ? [] : calls === 2 ? calmOnes : null)
    const res = await generatePlaylist(calm(''), { personal: tense, expand })
    expect(calls).toBe(2) // an empty round, then the round that covered the path
    expect(res.search.covered).toBe(true)
    expect(res.search.filled).toBe(0)
    expect(res.fromYou).toBe(res.playlist.length)
  })

  it('fills only small gaps, from artists in the user\'s listening, when their music runs out', async () => {
    const tense = history().filter((s) => s.arousal > 0.2)
    const taste = { artists: ['Jack Johnson', 'The Paper Kites', 'beabadoobee'], genres: ['indie pop'] }
    const res = await generatePlaylist(calm(''), { personal: tense, expand: async () => null, taste })
    expect(res.search.covered).toBe(false)
    expect(res.search.filled).toBeGreaterThan(0)
    expect(res.search.filled).toBeLessThan(res.fromYou) // mostly still theirs
    for (const t of res.playlist.filter((x) => x.gapFill)) {
      expect(taste.artists).toContain(t.artist)
      expect(t.explanation).toMatch(/not in your listening/)
    }
  })

  it('never uses catalog songs whose song or artist is not in the user\'s listening', async () => {
    const tense = history().filter((s) => s.arousal > 0.2)
    // Genre alone (indie, folk, ...) doesn't count: only artists they listen to.
    const res = await generatePlaylist(calm(''), { personal: tense, expand: async () => null, taste: { artists: [], genres: ['indie', 'indie folk', 'acoustic'] } })
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(res.fromYou).toBe(res.playlist.length)
    // A song they have, by an artist not otherwise theirs, may come from the catalog.
    const listened = { ...tense[0], song_id: 'spotify:x', spotify_id: 'x', title: 'Bloom', artist: 'The Paper Kites', source: 'genre' }
    const pool = inListening(MOCK_CATALOG, [...tense, listened], null)
    expect(pool.map((s) => s.title)).toEqual(['Bloom'])
    // Songs by similar artists count; songs merely found by genre search don't.
    const similar = { ...listened, title: 'Other', artist: 'Jack Johnson', source: 'similar' }
    expect(inListening(MOCK_CATALOG, [similar], null).map((s) => s.title)).toEqual(['Banana Pancakes', 'Better Together'])
    expect(inListening(MOCK_CATALOG, [{ ...similar, source: 'genre' }], null)).toEqual([])
  })

  it('calm score steers the picks but keeps UT-3 (ends fixed, distance never increases)', () => {
    const start = [-0.4, 0.6], goal = [0.4, -0.4]
    const pool = Array.from({ length: 40 }, (_, i) => {
      const t = i / 39
      return { song_id: i, valence: start[0] + t * 0.8, arousal: start[1] - t, duration_min: 3, bpm: 80, calm_score: i % 2 ? 0.9 : -0.9 }
    })
    const plain = orderPlaylist(pool, start, goal, 30)
    const ranked = orderPlaylist(pool, start, goal, 30, { quality: (s) => s.calm_score })
    expect(ranked[0].song_id).toBe(plain[0].song_id)
    expect(ranked.at(-1).song_id).toBe(plain.at(-1).song_id)
    for (let i = 1; i < ranked.length; i++) expect(distance(ranked[i], goal)).toBeLessThanOrEqual(distance(ranked[i - 1], goal))
    const calmShare = (p) => p.slice(1, -1).filter((s) => s.calm_score > 0).length
    expect(calmShare(ranked)).toBeGreaterThan(calmShare(plain))
  })

  it('random picks vary between runs but keep UT-3 (FR-3, NFR-5)', () => {
    const start = [-0.4, 0.6], goal = [0.4, -0.4]
    const pool = Array.from({ length: 80 }, (_, i) => {
      const t = i / 79
      return { song_id: i, valence: start[0] + t * 0.8 + ((i % 3) - 1) * 0.02, arousal: start[1] - t, duration_min: 3, bpm: 80, calm_score: 0 }
    })
    // Small seeded generator so the test is repeatable.
    const seeded = (seed) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
    const runs = [1, 2, 3, 4, 5].map((seed) => orderPlaylist(pool, start, goal, 30, { quality: (s) => s.calm_score, rand: seeded(seed) }))
    const closest = (p) => Math.min(...pool.map((c) => distance(c, p)))
    for (const pl of runs) {
      expect(distance(pl[0], start)).toBeLessThanOrEqual(closest(start) + 0.1)
      expect(distance(pl.at(-1), goal)).toBeLessThanOrEqual(closest(goal) + 0.1)
      for (let i = 1; i < pl.length; i++) expect(distance(pl[i], goal)).toBeLessThanOrEqual(distance(pl[i - 1], goal))
      const total = pl.reduce((s, t) => s + t.duration_min, 0)
      expect(total).toBeGreaterThanOrEqual(27)
      expect(total).toBeLessThanOrEqual(33)
    }
    const keys = new Set(runs.map((pl) => pl.map((s) => s.song_id).join(',')))
    expect(keys.size).toBeGreaterThan(1)
  })

  it('songs from recent sessions are held back when others fit', async () => {
    const once = await generatePlaylist(calm(''), { personal: history() })
    const ids = once.playlist.slice(1, -1).map((t) => t.song_id)
    const again = await generatePlaylist(calm(''), { personal: history(), recent: ids, rand: () => 0.5 })
    const repeats = again.playlist.slice(1, -1).filter((t) => ids.includes(t.song_id)).length
    expect(repeats).toBeLessThan(ids.length)
  })

  it('explanations name the audio traits and lyrics behind the mood', () => {
    const quietSad = { bpm: 68, valence: -0.5, arousal: -0.5, lyric_valence: -0.6, instrumental: false, source: 'top',
      features: { energy: 0.2, acousticness: 0.8, loudness: -16, valence: 0.2, mode: 0 } }
    const text = explain(quietSad, 'match', [-0.5, -0.5], [0.4, -0.4])
    expect(text).toMatch(/slow \(68 BPM\), low-energy, acoustic, quiet song with sad lyrics from your top tracks/)
    const catalogSong = { bpm: 120, valence: 0.5, arousal: 0.6, lyric_valence: null }
    expect(explain(catalogSong, 'settle', [0, 0], [0.5, 0.5])).toMatch(/high-energy, bright-sounding instrumental/)
    // Claude's reading wins over the classifier's; the lyric part stays short (no theme).
    const ironic = { bpm: 120, valence: 0.2, arousal: 0.5, lyric_valence: 0.6, llm_valence: -0.6, lyric_theme: 'a breakup' }
    expect(explain(ironic, 'shift', [0, 0], [0.5, 0.5])).toMatch(/with sad lyrics that/)
    // Mood tags are shown as pills above the explanation, not repeated in it.
    const tagged = { ...quietSad, mood_tags: ['melancholy', 'dreamy', 'calm'] }
    expect(explain(tagged, 'match', [-0.5, -0.5], [0.4, -0.4])).not.toMatch(/melancholy/)
  })

  it('explanations say why a personal song was picked', () => {
    const s = { bpm: 70, valence: 0, arousal: 0, source: 'top', instrumental: false }
    expect(explain(s, 'match', [0, 0], [0.4, -0.4])).toMatch(/from your top tracks/)
  })

  it('explanations name chosen and similar artists', () => {
    const s = { bpm: 70, valence: 0, arousal: 0, instrumental: false }
    expect(explain({ ...s, source: 'artist', picked: true }, 'match', [0, 0], [0.4, -0.4])).toMatch(/by an artist you chose/)
    expect(explain({ ...s, source: 'similar', similarTo: 'Bon Iver' }, 'match', [0, 0], [0.4, -0.4])).toMatch(/similar to Bon Iver/)
  })
})

describe('Variety and taste matching', () => {
  const seeded = (seed) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646

  it('spreads artists out among near-equal picks and keeps UT-3', () => {
    const start = [-0.4, 0.6], goal = [0.4, -0.4]
    // Five artists, each spread along the whole path, so every slice has a choice.
    const pool = Array.from({ length: 100 }, (_, i) => {
      const t = i / 99
      return { song_id: i, artist: `Artist ${i % 5}`, valence: start[0] + t * 0.8, arousal: start[1] - t, duration_min: 3, bpm: 80, calm_score: 0 }
    })
    for (const seed of [1, 2, 3, 4, 5]) {
      const pl = orderPlaylist(pool, start, goal, 30, { quality: () => 0, rand: seeded(seed) })
      for (let i = 1; i < pl.length; i++) expect(distance(pl[i], goal)).toBeLessThanOrEqual(distance(pl[i - 1], goal))
      // 10 songs, 5 artists: every artist used before any repeats, so at most 2 each.
      const counts = {}
      for (const t of pl) counts[t.artist] = (counts[t.artist] || 0) + 1
      expect(Math.max(...Object.values(counts))).toBeLessThanOrEqual(Math.ceil(pl.length / 5))
    }
  })

  it('draws recently heard artists last among near-equal picks', () => {
    const start = [-0.4, 0.6], goal = [0.4, -0.4]
    const pool = Array.from({ length: 100 }, (_, i) => {
      const t = i / 99
      return { song_id: i, artist: i % 2 ? 'old' : `new ${i}`, valence: start[0] + t * 0.8, arousal: start[1] - t, duration_min: 3, bpm: 80 }
    })
    const pl = orderPlaylist(pool, start, goal, 30, { quality: () => 0, rand: seeded(7), recentArtists: new Set(['old']) })
    expect(pl.filter((t) => t.artist === 'old').length).toBe(0)
  })

  it('keeps one copy of remasters and live versions', () => {
    const songs = [
      { song_id: 1, title: 'Holocene', artist: 'Bon Iver' },
      { song_id: 2, title: 'Holocene - Remastered 2021', artist: 'Bon Iver' },
      { song_id: 3, title: 'Holocene (Live)', artist: 'Bon Iver, Someone' },
      { song_id: 4, title: 'Holocene', artist: 'A Cover Band' },
    ]
    expect(dedupeSongs(songs).map((s) => s.song_id)).toEqual([1, 4])
  })

  it('genre match ignores songs with no genre and treats hyphens as spaces', () => {
    expect(genreMatch({ genre: '' }, ['rock'])).toBe(0)
    expect(genreMatch({ genre: 'unknown' }, ['rock'])).toBe(0)
    expect(genreMatch({ genre: 'Hip-Hop' }, ['hip hop'])).toBe(1)
    expect(genreMatch({ genre: 'indie rock' }, ['rock'])).toBe(1)
    expect(genreMatch({ genre: 'jazz' }, ['rock'])).toBe(0)
  })

  it('artist match is by credited name, not substring', () => {
    expect(artistMatch({ artist: 'Phoebe Bridgers, Bon Iver' }, ['bon iver'])).toBe(1)
    expect(artistMatch({ artist: 'Ravel' }, ['Ra'])).toBe(0)
  })

  it('chosen artists lead the playlist like chosen genres do', async () => {
    const songs = history().map((s, i) => ({ ...s, artist: i % 4 === 0 ? 'Favourite' : `Other ${i}`, genre: 'jazz' }))
    const base = await generatePlaylist(calm(''), { personal: songs })
    const picked = await generatePlaylist({ ...calm(''), artists: [{ name: 'Favourite' }] }, { personal: songs })
    const share = (p) => p.filter((t) => t.artist === 'Favourite').length
    expect(share(picked.playlist)).toBeGreaterThan(share(base.playlist))
  })
})

describe('FR-3 Liked Songs (user-library-read)', () => {
  const withSaved = () => history().map((s, i) => ({ ...s, source: ['top', 'saved', 'artist'][i % 3] }))

  it('familiar uses Liked Songs and explains them; new never does', async () => {
    // Top tracks only at the high-energy start, so the calm end must come from Liked Songs.
    const lib = withSaved().filter((s) => s.source !== 'top' || s.arousal > 0.3)
    const fam = await generatePlaylist(calm('familiar'), { personal: lib })
    const saved = fam.playlist.filter((t) => t.source === 'saved')
    expect(saved.length).toBeGreaterThan(0)
    for (const t of saved) expect(t.explanation).toContain('Liked Songs')
    const fresh = await generatePlaylist(calm('new'), { personal: withSaved() })
    expect(fresh.playlist.some((t) => t.source === 'saved' || t.source === 'top')).toBe(false)
  })

  it('counts Liked Songs as the user\'s own music', async () => {
    const res = await generatePlaylist(calm(''), { personal: withSaved() })
    expect(res.fromYou).toBe(res.playlist.length)
  })
})

describe('FR-3 iso path reaches both ends', () => {
  it('opens with the song nearest the start, not just the one farthest from the goal', () => {
    const start = [-0.6, -0.65], goal = [0.6, 0.5]
    // A far-off song (top-left) is farthest from the goal but nowhere near the start.
    const pool = [
      { song_id: 'far', valence: -0.9, arousal: 0.9, duration_min: 3 },
      { song_id: 'start', valence: -0.55, arousal: -0.6, duration_min: 3 },
      ...Array.from({ length: 12 }, (_, i) => ({ song_id: i, valence: -0.5 + i * 0.1, arousal: -0.5 + i * 0.09, duration_min: 3 })),
    ]
    const pl = orderPlaylist(pool, start, goal, 30)
    expect(pl[0].song_id).toBe('start')
    for (let i = 1; i < pl.length; i++) expect(distance(pl[i], goal)).toBeLessThanOrEqual(distance(pl[i - 1], goal))
  })

  it('borrows catalog songs when the user\'s music stops short of the start and goal', async () => {
    // Only mid-grid songs: the nearest is 0.32 from the Calm start (0.14 from the goal).
    const mid = history().filter((s) => Math.abs(s.valence) <= 0.3 && Math.abs(s.arousal) <= 0.3)
    // Only artists from their listening may fill: Linkin Park near the start, Jack Johnson near the goal.
    const taste = { artists: ['Linkin Park', 'Jack Johnson'], genres: [] }
    const res = await generatePlaylist(calm(''), { personal: mid, expand: async () => null, taste })
    for (const t of res.playlist.filter((x) => x.gapFill)) expect(taste.artists).toContain(t.artist)
    const own = (p) => Math.min(...mid.map((s) => distance(s, p)))
    expect(distance(res.playlist[0], res.start)).toBeLessThan(own(res.start))
    expect(distance(res.playlist[0], res.start)).toBeLessThan(0.2)
    expect(distance(res.playlist.at(-1), res.goal)).toBeLessThanOrEqual(own(res.goal))
  })
})

describe('FR-3 lyrics first: only lyric-classified songs make the playlist', () => {
  // Three copies of the listening history (distinct titles), so plenty of
  // songs sit near the path beyond the first 40-song lyric shortlist.
  const big = () => [0, 1, 2].flatMap((k) => unscored(history()).map((s) => ({
    ...s, song_id: `${s.song_id}-${k}`, spotify_id: `${s.spotify_id}-${k}`, title: `${s.title} v${k}`, artist: `Artist ${k}-${s.spotify_id}`,
  })))
  // Lyrics server stub: flags everything in the first request as self-harm and
  // scores the rest, so playlists must come from later requests.
  const server = () => {
    const calls = []
    const flagged = new Set()
    const score = async (songs) => {
      calls.push(songs.map((s) => s.spotify_id))
      return Object.fromEntries(songs.map((s) => {
        if (calls.length === 1) { flagged.add(s.spotify_id); return [s.spotify_id, { status: 'scored', lyric_valence: 0, flags: 'self_harm' }] }
        return [s.spotify_id, { status: 'scored', lyric_valence: 0.1, llm_valence: 0.1, flags: '' }]
      }))
    }
    return { calls, flagged, score }
  }

  it('keeps scoring along the path and uses only songs whose lyrics were classified', async () => {
    const srv = server()
    const res = await generatePlaylist(calm(''), { personal: big(), scoreLyrics: srv.score })
    expect(srv.calls.length).toBeGreaterThan(1)
    expect(srv.calls[0].length).toBeLessThanOrEqual(40)
    const mine = res.playlist.filter((t) => t.source)
    expect(mine.length).toBeGreaterThan(0)
    for (const t of mine) expect(t.lyricStatus).toBe('scored')
    expect(res.playlist.some((t) => srv.flagged.has(t.spotify_id))).toBe(false)
    expect(res.classified).toBe(res.playlist.length)
    expect(res.lyrics.unchecked).toBe(0)
    // No song is sent twice.
    const sent = srv.calls.flat()
    expect(new Set(sent).size).toBe(sent.length)
  })

  it('falls back to unchecked songs when the time budget runs out, and counts them', async () => {
    const srv = server()
    const res = await generatePlaylist(calm(''), { personal: big(), scoreLyrics: srv.score, totalBudgetMs: 0 })
    expect(srv.calls.length).toBe(1)
    expect(res.playlist.some((t) => srv.flagged.has(t.spotify_id))).toBe(false)
    expect(res.playlist.length).toBeGreaterThan(0)
    // Every song of theirs left unclassified is reported, so the UI can say so.
    expect(res.lyrics.unchecked).toBe(res.playlist.filter((t) => t.source && !t.lyricsChecked).length)
  })

  it('prefers the user\'s classified songs over their unclassified ones', async () => {
    // Half the history already classified, half fresh from Spotify.
    const mixed = big().map((s, i) => (i % 2 ? s : { ...s, lyric_valence: 0, lyricsChecked: true, lyricStatus: 'scored' }))
    const res = await generatePlaylist(calm(''), { personal: mixed })
    const mine = res.playlist.filter((t) => t.source)
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.every((t) => t.lyric_valence != null)).toBe(true)
  })

  it('stops after one request when the lyrics server is offline', async () => {
    let calls = 0
    const res = await generatePlaylist(calm(''), { personal: big(), scoreLyrics: async () => { calls++; return {} } })
    expect(calls).toBe(1)
    expect(res.lyrics.offline).toBe(true)
  })
})

// Regression: lyrics-first used to drop every unclassified song of the user's,
// and songs from new artists (fresh from Spotify search) are always
// unclassified until the lyrics service reads them, so "New" playlists had
// no new artists when the service was offline or slow.
describe('FR-3 new artists survive lyrics-first', () => {
  const fresh = () => unscored(history()).map((s, i) => ({ ...s, artist: `Artist ${i}`, source: ['top', 'similar', 'genre'][i % 3] }))
  const isNew = (t) => t.source === 'similar' || t.source === 'genre'

  it('keeps new-artist songs when the lyrics service is offline', async () => {
    const res = await generatePlaylist(calm('new'), { personal: fresh(), scoreLyrics: async () => ({}) })
    expect(res.lyrics.offline).toBe(true)
    expect(res.playlist.filter(isNew).length).toBeGreaterThan(0)
    expect(res.playlist.some((t) => t.source === 'top')).toBe(false)
  })

  it('keeps new-artist songs with no lyrics service at all', async () => {
    const res = await generatePlaylist(calm('new'), { personal: fresh() })
    expect(res.playlist.filter(isNew).length).toBeGreaterThan(0)
  })

  it('keeps new-artist songs Genius has no lyrics for', async () => {
    const notFound = async (songs) => Object.fromEntries(songs.map((s) => [s.spotify_id, { status: 'not_found' }]))
    const res = await generatePlaylist(calm('new'), { personal: fresh(), scoreLyrics: notFound })
    expect(res.playlist.filter(isNew).length).toBeGreaterThan(0)
  })

  it('"New" sends new-artist songs for lyric scoring, never top tracks', async () => {
    const sent = []
    const record = async (songs) => { sent.push(...songs); return Object.fromEntries(songs.map((s) => [s.spotify_id, { status: 'scored', lyric_valence: 0 }])) }
    await generatePlaylist(calm('new'), { personal: fresh(), scoreLyrics: record })
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every(isNew)).toBe(true)
  })
})

describe('FR-3 playlist check: one Claude call reads the finished playlist', () => {
  // Check stub: rejects the ids in `reject`, approves the rest, tags every song.
  const checker = (reject = new Set()) => {
    const calls = []
    const verify = async (goal, playlist) => {
      calls.push({ goal, ids: playlist.map((t) => t.spotify_id) })
      return Object.fromEntries(playlist.map((t) => [t.spotify_id, { fits: !reject.has(t.spotify_id), mood_tags: ['calm'], lyric_theme: 'a theme', flags: '' }]))
    }
    return { calls, verify }
  }
  const minutes = (p) => p.reduce((s, t) => s + t.duration_min, 0)

  it('swaps out a misfit, keeps the approved songs, and checks only once more', async () => {
    const plain = await generatePlaylist(calm(''), { personal: history() })
    const bad = plain.playlist[Math.floor(plain.playlist.length / 2)].spotify_id
    const c = checker(new Set([bad]))
    const res = await generatePlaylist(calm(''), { personal: history(), verify: c.verify })
    expect(c.calls.length).toBe(2)
    expect(c.calls[0].goal).toMatchObject({ name: 'Calm', end: ROUTES.Calm.endLabel })
    expect(res.playlist.some((t) => t.spotify_id === bad)).toBe(false)
    expect(res.check).toMatchObject({ rounds: 2, replaced: 1, unchecked: 0, offline: false })
    // Only the misfit's slot changed: every other approved song stayed.
    const kept = plain.playlist.filter((t) => t.spotify_id !== bad).map((t) => t.spotify_id)
    for (const id of kept) expect(res.playlist.map((t) => t.spotify_id)).toContain(id)
    // Still an iso playlist of the right length (FR-3, NFR-5), with Claude's tags.
    expect(minutes(res.playlist)).toBeGreaterThanOrEqual(27)
    expect(minutes(res.playlist)).toBeLessThanOrEqual(33)
    expect(distance(res.playlist[0], res.start)).toBeLessThan(distance(res.playlist.at(-1), res.start))
    for (const t of res.playlist) {
      expect(t.mood_tags).toEqual(['calm'])
      expect(t.explanation).toBeTruthy()
    }
  })

  it('makes at most two calls even if Claude keeps rejecting, and counts what went unchecked', async () => {
    const calls = []
    const verify = async (goal, playlist) => {
      calls.push(playlist.length)
      return Object.fromEntries(playlist.map((t) => [t.spotify_id, { fits: false, mood_tags: [], flags: '' }]))
    }
    const res = await generatePlaylist(calm(''), { personal: history(), verify })
    expect(calls.length).toBe(2)
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(res.check.unchecked).toBe(res.playlist.length)
  })

  it('shows the playlist unchanged when Claude is offline or time is up', async () => {
    const plain = await generatePlaylist(calm(''), { personal: history() })
    const offline = await generatePlaylist(calm(''), { personal: history(), verify: async () => ({}) })
    expect(offline.playlist.map((t) => t.spotify_id)).toEqual(plain.playlist.map((t) => t.spotify_id))
    expect(offline.check).toMatchObject({ rounds: 1, offline: true, checked: 0 })

    const c = checker()
    const late = await generatePlaylist(calm(''), { personal: history(), verify: c.verify, verifyDeadlineMs: 0 })
    expect(c.calls.length).toBe(0)
    expect(late.check.rounds).toBe(0)
    expect(plain.check).toBeNull()
  })

  it('re-plans the whole playlist when the opening song is the misfit', async () => {
    const plain = await generatePlaylist(calm(''), { personal: history() })
    const opener = plain.playlist[0].spotify_id
    const res = await generatePlaylist(calm(''), { personal: history(), verify: checker(new Set([opener])).verify })
    expect(res.playlist.some((t) => t.spotify_id === opener)).toBe(false)
    expect(minutes(res.playlist)).toBeGreaterThanOrEqual(27)
    expect(minutes(res.playlist)).toBeLessThanOrEqual(33)
    // The new opener is the closest remaining song to the start (UT-3 still holds).
    const others = history().filter((s) => s.spotify_id !== opener)
    const best = Math.min(...others.map((s) => distance(s, res.start)))
    expect(distance(res.playlist[0], res.start)).toBeLessThanOrEqual(best + 0.2)
  })

  it('one approving call is enough when everything fits', async () => {
    const c = checker()
    const res = await generatePlaylist(calm(''), { personal: history(), verify: c.verify })
    expect(c.calls.length).toBe(1)
    expect(res.check).toMatchObject({ rounds: 1, replaced: 0, checked: res.playlist.length })
  })
})
