// Scaling regression: the planner used Math.min(...list) / Math.max(...list),
// which overflowed the call stack at about 130,000 songs. It must order a pool
// larger than that (scripts/benchmark.mjs measures up to 1,000,000 songs).
import { describe, expect, it } from 'vitest'
import { distance, orderPlaylist } from './planner.js'

describe('orderPlaylist at scale', () => {
  it('orders 200,000 songs without a stack overflow, still in iso order', () => {
    let x = 7
    const rand = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
    const songs = Array.from({ length: 200000 }, (_, i) => ({
      song_id: i, artist: `a${i % 500}`, valence: rand() * 2 - 1, arousal: rand() * 2 - 1, duration_min: 3.5, bpm: 80,
    }))
    const start = [-0.4, 0.6]
    const goal = [0.4, -0.4]
    const list = orderPlaylist(songs, start, goal, 30, { rand, quality: () => 0 })
    expect(list.length).toBeGreaterThan(0)
    for (let i = 1; i < list.length; i++) expect(distance(list[i], goal)).toBeLessThanOrEqual(distance(list[i - 1], goal) + 1e-9)
  })
})
