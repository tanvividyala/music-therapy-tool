// Mood-algorithm fixes (FR-3): audio-anchored arousal, Claude's lyric valence
// in the calm score, worded explanations, Release's bent route, the user's
// mood feedback, and the iso order still holding with all of them.
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../config.js'
import { generatePlaylist } from './api.js'
import { audioArousalRaw, blendArousal, estimateMood, featureRow } from './mood.js'
import { distance, distToPath, explain, orderPlaylist, pointAtGoalDistance, routePath } from './planner.js'
import { calmScore } from './scoring.js'

const QUIET = { energy: 0.15, valence: 0.2, acousticness: 0.9, loudness: -22, mode: 0 }
const LOUD = { energy: 0.9, valence: 0.85, acousticness: 0.05, loudness: -4, mode: 1 }
const SETTINGS = { share: 0.6, mean: 0.22, std: 0.53 }

describe('arousal follows the sound (mirror of tests/test_mood_model.py)', () => {
  it('the audio index ranks loud, energetic, non-acoustic songs higher', () => {
    expect(audioArousalRaw(LOUD)).toBeGreaterThan(audioArousalRaw(QUIET))
    expect(audioArousalRaw({ valence: 0.5 })).toBeNull()
  })

  it('blends audio and model arousal, and leaves it alone without settings', () => {
    expect(blendArousal(0.1, LOUD, null, 0.45)).toBe(0.1)
    const audio = ((audioArousalRaw(LOUD) - 0.22) / 0.53) * 0.45
    expect(blendArousal(0.1, LOUD, SETTINGS, 0.45)).toBeCloseTo(0.6 * Math.min(1, audio) + 0.4 * 0.1, 6)
    // A song the model calls calm but that sounds loud moves up.
    expect(blendArousal(-0.5, LOUD, SETTINGS, 0.45)).toBeGreaterThan(-0.5)
  })

  it('estimateMood applies the exported blend to arousal only', () => {
    const cols = Object.keys(featureRow({}, []))
    const model = {
      columns: cols, genres: [], intercept: [0, 0], raw_mean: [0, 0], raw_std: [1, 1], center: [0, 0], spread: 0.45,
      coef: [cols.map((c) => (c === 'audio_valence' ? 1 : 0)), cols.map(() => 0)],
    }
    const [v0, a0] = estimateMood(LOUD, model)
    const [v1, a1] = estimateMood(LOUD, { ...model, audio_arousal: SETTINGS })
    expect(v1).toBe(v0)
    expect(a0).toBe(0)
    expect(a1).toBeGreaterThan(0)
  })
})

describe('calm score reads Claude\'s lyric valence first', () => {
  it('an ironic upbeat-sounding breakup song scores less calm', () => {
    const base = { bpm: 80, est_arousal: 0 }
    expect(calmScore({ ...base, lyric_valence: 0.6, llm_valence: -0.6 })).toBeLessThan(calmScore({ ...base, lyric_valence: 0.6 }))
    expect(calmScore({ ...base, lyric_valence: null, llm_valence: null })).toBeCloseTo(0.5 * 0 + 0.5 * (1 - 2 * 0.3), 6)
  })
})

describe('explanations say closeness in words', () => {
  it('has no decimal distances', () => {
    const song = { bpm: 70, valence: 0.3, arousal: -0.3, lyric_valence: 0.2 }
    for (const stage of ['match', 'shift', 'settle']) {
      const text = explain(song, stage, [-0.4, 0.6], [0.4, -0.4])
      expect(text).not.toMatch(/\d\.\d/)
      expect(text.length).toBeGreaterThan(20)
    }
  })
})

describe('Release bends through its peak', () => {
  const { start, end: goal, via } = ROUTES.Release

  it('keeps the peak where distance to the goal still falls along both legs', () => {
    expect(routePath(start, goal, via)[1]).toEqual(via[0])
    expect(routePath([0.28, -0.1], goal, via)).toHaveLength(2) // already next to the goal: no detour
    // A low, sad start still gets a peak, pulled in so the iso order holds.
    const low = routePath([-0.6, -0.6], goal, via)
    expect(low).toHaveLength(3)
    expect(low[1][1]).toBeGreaterThan(0)
    for (const path of [routePath(start, goal, via), low]) {
      for (let i = 0; i < path.length - 1; i++) {
        for (let t = 0; t < 1; t += 0.05) {
          const at = (u) => [path[i][0] + u * (path[i + 1][0] - path[i][0]), path[i][1] + u * (path[i + 1][1] - path[i][1])]
          const g = (q) => Math.hypot(q[0] - goal[0], q[1] - goal[1])
          expect(g(at(t + 0.05))).toBeLessThanOrEqual(g(at(t)) + 1e-9)
        }
      }
    }
  })

  it('pointAtGoalDistance walks the route', () => {
    const path = routePath(start, goal, via)
    expect(pointAtGoalDistance(path, goal, 99)).toEqual(start)
    expect(pointAtGoalDistance(path, goal, 0)).toEqual(goal)
    const peakD = Math.hypot(via[0][0] - goal[0], via[0][1] - goal[1])
    const p = pointAtGoalDistance(path, goal, peakD)
    expect(p[0]).toBeCloseTo(via[0][0], 3)
    expect(p[1]).toBeCloseTo(via[0][1], 3)
  })

  it('the playlist climbs in energy before it settles, and distance to the goal never rises', () => {
    // A dense grid of songs, 3 min each.
    const pool = []
    for (let v = -1; v <= 1.001; v += 0.1) for (let a = -1; a <= 1.001; a += 0.1) pool.push({ song_id: pool.length, valence: v, arousal: a, duration_min: 3, bpm: 90 })
    const list = orderPlaylist(pool, start, goal, 45, { via })
    for (let k = 1; k < list.length; k++) expect(distance(list[k], goal)).toBeLessThanOrEqual(distance(list[k - 1], goal) + 1e-9)
    const peak = Math.max(...list.map((s) => s.arousal))
    expect(peak).toBeGreaterThan(start[1] + 0.3) // energy really climbs
    expect(list.findIndex((s) => s.arousal === peak)).toBeLessThan((list.length * 2) / 3) // the peak comes before the settle
    expect(list[list.length - 1].arousal).toBeLessThan(peak) // ...then settles
    const straight = orderPlaylist(pool, start, goal, 45)
    const off = (l) => l.reduce((s, x) => s + distToPath(x, routePath(start, goal, via)), 0) / l.length
    expect(off(list)).toBeLessThan(off(straight))
  })
})

describe('the user\'s mood feedback moves a song', () => {
  it('a nudged song is placed at its corrected mood and says so', async () => {
    const songs = []
    for (let v = -0.9; v <= 0.91; v += 0.3) {
      for (let a = -0.9; a <= 0.91; a += 0.3) {
        const n = songs.length
        const mood = [Math.round(v * 100) / 100, Math.round(a * 100) / 100]
        songs.push({ song_id: `spotify:t${n}`, spotify_id: `t${n}`, title: `Track ${n}`, artist: `A${n % 9}`, genre: 'pop', bpm: 80, duration_min: 3.5,
          lyric_valence: 0, lyricsChecked: true, lyricStatus: 'scored', instrumental: false, mood, valence: mood[0], arousal: mood[1], source: 'top' })
      }
    }
    const answers = { mood: ROUTES.Calm.start, goal: 'Calm', length: 30, genres: [], texture: { lyrics: '', loudness: '', familiarity: '' } }
    const plain = await generatePlaylist(answers, { personal: songs })
    const last = plain.playlist[plain.playlist.length - 1]
    // Tell Muiso the closing song actually felt much more intense.
    const res = await generatePlaylist(answers, { personal: songs, nudges: { [last.song_id]: [0, 0.6] } })
    const again = res.playlist.find((t) => t.song_id === last.song_id)
    if (again) {
      expect(again.arousal).toBeCloseTo(last.arousal + 0.6, 6)
      expect(again.explanation).toMatch(/your feedback/)
    }
    expect(res.playlist[res.playlist.length - 1].song_id).not.toBe(last.song_id)
  })
})
