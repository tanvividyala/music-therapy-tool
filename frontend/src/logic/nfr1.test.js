// NFR-1: a playlist within 60 s of questionnaire submission. The time is
// simulated (fake timers and a fake performance clock), and every outside
// service is made as slow as it can be, so this is a worst case, not an average:
// if it holds here it holds for every request, so the 95% target holds too.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROUTES } from '../config.js'
import { NFR1_LIMIT_MS, generatePlaylist, withDeadline } from './api.js'

const never = () => new Promise(() => {}) // a service that never answers
const slow = (ms, value) => () => new Promise((r) => setTimeout(() => r(value), ms))

// The user's listening, spread over the mood grid, lyrics not yet scored.
function listening() {
  const songs = []
  let n = 0
  for (let v = -0.9; v <= 0.9; v += 0.3) {
    for (let a = -0.9; a <= 0.9; a += 0.3) {
      const mood = [Math.round(v * 100) / 100, Math.round(a * 100) / 100]
      songs.push({
        song_id: `spotify:t${n}`, spotify_id: `t${n}`, title: `Track ${n}`, artist: `Artist ${n}`, genre: 'indie pop',
        bpm: 80, duration_min: 3.5, lyric_valence: null, lyricsChecked: false, instrumental: false,
        mood, valence: mood[0], arousal: mood[1], source: n % 2 ? 'artist' : 'top',
      })
      n++
    }
  }
  return songs
}

const answers = (goal = 'Calm', length = 30) => ({ mood: ROUTES[goal].start, goal, length, genres: [], texture: { lyrics: '', loudness: '', familiarity: '' } })

/** Run generatePlaylist under simulated time; returns { res, simulatedMs }. */
async function timed(run) {
  const t0 = performance.now()
  let res = null
  const job = run().then((r) => { res = r })
  // Step the clock a second at a time until the playlist is ready (or 2 minutes pass).
  for (let s = 0; s < 120 && !res; s++) await vi.advanceTimersByTimeAsync(1000)
  await job
  return { res, simulatedMs: performance.now() - t0 }
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }))
afterEach(() => vi.useRealTimers())

describe('NFR-1: playlist within 60 s of submission, even when services hang', () => {
  it('listening search, lyrics service and Claude check all never answer', async () => {
    const { res, simulatedMs } = await timed(() => generatePlaylist(answers(), {
      personal: listening().slice(0, 5), // too few to cover the path, so it keeps searching
      expand: never,
      scoreLyrics: never,
      verify: never,
    }))
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(simulatedMs).toBeLessThanOrEqual(NFR1_LIMIT_MS)
    expect(res.elapsedMs).toBeLessThanOrEqual(NFR1_LIMIT_MS)
    res.playlist.forEach((t) => expect(t.explanation).toBeTruthy())
  })

  it('services that answer, but slowly (each call 25 s)', async () => {
    const { res, simulatedMs } = await timed(() => generatePlaylist(answers('Sleep', 60), {
      personal: listening(),
      expand: slow(25000, []),
      scoreLyrics: slow(25000, {}),
      verify: slow(25000, {}),
    }))
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(simulatedMs).toBeLessThanOrEqual(NFR1_LIMIT_MS)
  })

  it('counts from submission: time spent before generatePlaylist (the first listening search) is inside the 60 s', async () => {
    const submitted = performance.now()
    await vi.advanceTimersByTimeAsync(20000) // App.jsx caps the first search at 20 s
    const { res } = await timed(() => generatePlaylist(answers(), {
      personal: listening().slice(0, 5), expand: never, scoreLyrics: never, verify: never, startedAt: submitted,
    }))
    expect(res.elapsedMs).toBeGreaterThanOrEqual(20000)
    expect(performance.now() - submitted).toBeLessThanOrEqual(NFR1_LIMIT_MS)
  })

  it('every goal and session length, with every service hung', async () => {
    for (const goal of Object.keys(ROUTES)) {
      for (const length of [30, 45, 60]) {
        const { res, simulatedMs } = await timed(() => generatePlaylist(answers(goal, length), {
          personal: listening(), expand: never, scoreLyrics: never, verify: never,
        }))
        expect(simulatedMs, `${goal} ${length}`).toBeLessThanOrEqual(NFR1_LIMIT_MS)
        const total = res.playlist.reduce((s, t) => s + t.duration_min, 0)
        expect(Math.abs(total - length), `${goal} ${length}`).toBeLessThanOrEqual(3) // NFR-5 still holds
      }
    }
  })
})

describe('withDeadline', () => {
  it('passes a timely answer through, and gives the fallback for late, hung or failed calls', async () => {
    const now = performance.now()
    const on = withDeadline(slow(100, 'ok')(), now + 1000, 'late')
    const hung = withDeadline(never(), now + 1000, 'late')
    const failed = withDeadline(Promise.reject(new Error('x')), now + 1000, 'failed')
    const already = withDeadline(never(), now - 5, 'past')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await on).toBe('ok')
    expect(await hung).toBe('late')
    expect(await failed).toBe('failed')
    expect(await already).toBe('past')
  })
})
