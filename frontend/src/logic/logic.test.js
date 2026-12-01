// Frontend mirrors of UT-1, UT-2, UT-3, plus FR-3 / NFR-5 checks on the
// mock catalog for every goal and session length.
import { describe, expect, it } from 'vitest'
import { ROUTES, SESSION_LENGTHS } from '../config.js'
import { generatePlaylist } from './api.js'
import { distance, orderPlaylist } from './planner.js'
import { isDistress } from './questionnaire.js'
import { calmScore } from './scoring.js'

describe('UT-1 distress detection (FR-2)', () => {
  it('returns True, False, True for the three test inputs', () => {
    expect(isDistress({ stress: 5, wellbeing: [5, 5, 5] })).toBe(true) // sum 20
    expect(isDistress({ stress: 5, wellbeing: [4, 4, 4] })).toBe(false) // sum 17
    expect(isDistress({ stress: 2, wellbeing: [1, 8, 1] })).toBe(true) // one item at 8
  })

  it('uses inclusive thresholds and counts stress as a response', () => {
    expect(isDistress({ stress: 7, wellbeing: [7, 4, 1] })).toBe(false) // sum 19
    expect(isDistress({ stress: 8, wellbeing: [1, 1, 1] })).toBe(true)
    expect(isDistress({ stress: 7, wellbeing: [1, 1, 1] })).toBe(false)
  })
})

describe('UT-2 calm score (FR-3)', () => {
  const slow = { bpm: 60, muse_arousal: -0.6, lyric_valence: 0.2 }
  const fast = { bpm: 160, muse_arousal: 0.7, lyric_valence: 0.2 }
  const instr = { bpm: 70, muse_arousal: -0.3, lyric_valence: null }
  it('scores in range, slow > fast, instrumental works, input unchanged', () => {
    const before = JSON.stringify([slow, fast, instr])
    for (const s of [slow, fast, instr]) {
      const v = calmScore(s)
      expect(v).toBeGreaterThanOrEqual(-1)
      expect(v).toBeLessThanOrEqual(1)
    }
    expect(calmScore(slow)).toBeGreaterThan(calmScore(fast))
    expect(JSON.stringify([slow, fast, instr])).toBe(before)
  })
})

describe('UT-3 iso ordering (FR-3, NFR-5)', () => {
  const start = [-0.4, 0.6]
  const goal = [0.4, -0.4]
  const candidates = Array.from({ length: 20 }, (_, i) => {
    const t = i / 19
    return { song_id: i, valence: start[0] + t * (goal[0] - start[0]), arousal: start[1] + t * (goal[1] - start[1]), duration_min: 3.5 }
  })
  it('orders from start to goal within 27-33 min', () => {
    const before = JSON.stringify(candidates)
    const pl = orderPlaylist(candidates, start, goal, 30)
    const closest = (p) => Math.min(...candidates.map((c) => distance(c, p)))
    expect(distance(pl[0], start)).toBeCloseTo(closest(start))
    expect(distance(pl.at(-1), goal)).toBeCloseTo(closest(goal))
    for (let i = 1; i < pl.length; i++) expect(distance(pl[i], goal)).toBeLessThanOrEqual(distance(pl[i - 1], goal))
    const total = pl.reduce((s, t) => s + t.duration_min, 0)
    expect(total).toBeGreaterThanOrEqual(27)
    expect(total).toBeLessThanOrEqual(33)
    pl.forEach((t) => expect(t.explanation.length).toBeGreaterThan(0))
    expect(JSON.stringify(candidates)).toBe(before)
  })
})

describe('generatePlaylist on the mock catalog (FR-3, NFR-1, NFR-5)', () => {
  for (const goalName of Object.keys(ROUTES)) {
    for (const length of SESSION_LENGTHS) {
      it(`${goalName}, ${length} min`, async () => {
        const res = await generatePlaylist({ mood: ROUTES[goalName].start, goal: goalName, length })
        const pl = res.playlist
        const total = pl.reduce((s, t) => s + t.duration_min, 0)
        expect(total).toBeGreaterThanOrEqual(length - 3)
        expect(total).toBeLessThanOrEqual(length + 3)
        for (let i = 1; i < pl.length; i++) expect(distance(pl[i], res.goal)).toBeLessThanOrEqual(distance(pl[i - 1], res.goal))
        pl.forEach((t) => expect(t.explanation).toBeTruthy())
        expect(res.elapsedMs).toBeLessThan(60000)
      })
    }
  }
})

describe('mood model toggle (temporary)', () => {
  it('withMoodModel swaps valence/arousal and leaves the input unchanged', async () => {
    const { withMoodModel } = await import('./catalog.js')
    const songs = [{ song_id: 1, valence: 0, arousal: 0, mood: { rules: [0.1, -0.2], learned: [0.5, 0.6] } }, { song_id: 2, valence: 0.3, arousal: 0.4 }]
    const before = JSON.stringify(songs)
    const r = withMoodModel(songs, 'rules')
    const l = withMoodModel(songs, 'learned')
    expect([r[0].valence, r[0].arousal, r[0].est_arousal]).toEqual([0.1, -0.2, -0.2])
    expect([l[0].valence, l[0].arousal]).toEqual([0.5, 0.6])
    expect(r[1]).toEqual(songs[1]) // no mood estimates -> unchanged (mock catalog)
    expect(JSON.stringify(songs)).toBe(before)
  })
})
