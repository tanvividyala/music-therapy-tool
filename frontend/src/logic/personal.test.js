// FR-3: learned mood model in the browser (mirror of tests/test_mood_model.py) and
// playlists built from the user's own Spotify listening.
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../config.js'
import { generatePlaylist, withLyrics } from './api.js'
import { chooseModel, estimateMood, featureRow, genreBucket, intensity } from './mood.js'
import { distance, explain, orderPlaylist } from './planner.js'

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

// A listening history spread over the whole mood grid, 3.5 min a track.
function history() {
  const songs = []
  let n = 0
  for (let v = -0.9; v <= 0.9; v += 0.3) {
    for (let a = -0.9; a <= 0.9; a += 0.3) {
      const source = n % 2 ? 'artist' : 'top'
      const mood = [Math.round(v * 100) / 100, Math.round(a * 100) / 100]
      songs.push({
        song_id: `spotify:t${n}`, spotify_id: `t${n}`, title: `Track ${n}`, artist: 'Someone', genre: 'indie pop',
        bpm: 80, duration_min: 3.5, lyric_valence: null, instrumental: false, mood, valence: mood[0], arousal: mood[1], source,
      })
      n++
    }
  }
  return songs
}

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
    const res = await generatePlaylist(calm(''), { personal: history(), scoreLyrics: async (songs) => { asked = songs.length; return {} } })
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

  it('fills only small, taste-matched gaps when the user\'s music runs out', async () => {
    const tense = history().filter((s) => s.arousal > 0.2)
    const res = await generatePlaylist(calm(''), { personal: tense, expand: async () => null, taste: { artists: [], genres: ['indie pop'] } })
    expect(res.search.covered).toBe(false)
    expect(res.search.filled).toBeGreaterThan(0)
    expect(res.search.filled).toBeLessThan(res.fromYou) // mostly still theirs
    for (const t of res.playlist.filter((x) => x.gapFill)) expect(t.explanation).toMatch(/outside your listening/)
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
})
