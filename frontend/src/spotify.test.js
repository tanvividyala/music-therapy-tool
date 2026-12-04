// @vitest-environment jsdom
// Spotify rate limits: a short Retry-After is retried once; a long one fails
// only that request. Muiso never pauses Spotify calls.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findArtists, similarArtists } from './spotify.js'

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers })

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('muiso.spotify.token', JSON.stringify({ access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600e3 }))
})
afterEach(() => vi.unstubAllGlobals())

describe('Spotify rate limits', () => {
  it('a QUOTA_EXCEEDED 429 fails that request only and does not block the next', async () => {
    const fetch = vi.fn(async () => json(429, { error: { status: 429, message: 'Too many requests', reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '72723' }))
    vi.stubGlobal('fetch', fetch)
    expect(await findArtists('phoebe')).toEqual([]) // search box: empty, not an error
    await findArtists('another')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('waits out a short Retry-After and retries once', async () => {
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async () => (n++ === 0
      ? json(429, { error: { message: 'Too many requests' } }, { 'Retry-After': '0' })
      : json(200, { artists: { items: [{ id: 'a1', name: 'Phoebe Bridgers', images: [], genres: [] }] } }))))
    expect((await findArtists('phoebe b')).map((a) => a.name)).toEqual(['Phoebe Bridgers'])
  })

  it('similar artists use one search, skip the 403 endpoints, and retry after a failed lookup', async () => {
    const urls = []
    let empty = true
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(String(url))
      if (empty) return json(500, { error: { message: 'server error' } })
      return json(200, { tracks: { items: [{ id: 't1', artists: [{ id: 's1', name: 'Seed' }, { id: 'c1', name: 'Collab' }] }] } })
    }))
    const seed = { id: 's1', name: 'Seed', genres: [] }
    expect(await similarArtists(seed)).toEqual([])
    empty = false
    expect((await similarArtists(seed)).map((a) => a.name)).toEqual(['Collab'])
    expect(urls.some((u) => u.includes('related-artists') || u.includes('/artists?ids'))).toBe(false)
  })
})
