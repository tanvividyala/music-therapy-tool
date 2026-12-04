// FR-3: English-language songs only (spec section 5).
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../config.js'
import { generatePlaylist, withLyrics } from './api.js'
import { nonEnglish, nonLatinScript } from './language.js'

describe('FR-3 non-English songs are filtered out', () => {
  it('spots non-Latin titles and artists, but not accents or symbols', () => {
    expect(nonLatinScript({ title: '你在下個路口等我', artist: '熊天平' })).toBe(true)
    expect(nonLatinScript({ title: "It's Alright", artist: '메이트' })).toBe(true)
    expect(nonLatinScript({ title: 'Я теперь композитор', artist: 'The Unb' })).toBe(true)
    expect(nonLatinScript({ title: 'Halo', artist: 'Beyoncé' })).toBe(false)
    expect(nonLatinScript({ title: 'Hoppípolla', artist: 'Sigur Rós' })).toBe(false)
    expect(nonLatinScript({ title: '<<<F△i†H>>', artist: '✝ DE△D VIRGIN ✝' })).toBe(false)
    expect(nonEnglish({ title: 'Despacito', artist: 'Luis Fonsi', lyricStatus: 'non_english' })).toBe(true)
  })

  it('withLyrics drops songs the lyrics service found non-English', () => {
    const song = { spotify_id: 'a', title: 'Despacito', artist: 'Luis Fonsi', source: 'top' }
    expect(withLyrics([song], { a: { status: 'non_english' } }, null)).toEqual([])
    expect(withLyrics([song], { a: { status: 'not_found' } }, null)).toHaveLength(1)
  })

  it('playlists never include non-English songs from the user or the catalog', async () => {
    const personal = []
    let n = 0
    for (let v = -0.9; v <= 0.9; v += 0.3) {
      for (let a = -0.9; a <= 0.9; a += 0.3) {
        const mood = [Math.round(v * 100) / 100, Math.round(a * 100) / 100]
        const korean = n % 2 === 0
        personal.push({
          song_id: `spotify:t${n}`, spotify_id: `t${n}`, title: korean ? `노래 ${n}` : `Track ${n}`, artist: 'Someone',
          genre: 'indie pop', bpm: 80, duration_min: 3.5, mood, valence: mood[0], arousal: mood[1], source: 'top',
        })
        n++
      }
    }
    const res = await generatePlaylist(
      { mood: ROUTES.Calm.start, goal: 'Calm', length: 30, genres: [], texture: { lyrics: '', loudness: '', familiarity: '' } },
      { personal },
    )
    expect(res.playlist.length).toBeGreaterThan(0)
    expect(res.playlist.some(nonEnglish)).toBe(false)
  })
})
