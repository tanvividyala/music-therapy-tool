// History: past sessions shown again (NFR-2: local only, no lyric text).
import { describe, expect, it } from 'vitest'
import { historyRows, resultFromSession, snapshot } from './history.js'

const track = { song_id: 7, title: 'Holocene', artist: 'Bon Iver', genre: 'indie folk', bpm: 72, duration_min: 5.6, valence: 0.1, arousal: -0.3,
  stage: 'shift', spotify_id: 'abc', lyric_valence: 0.2, lyric_text: 'never stored', features: { energy: 0.2 } }

describe('History', () => {
  it('keeps only display fields with a saved track', () => {
    const s = snapshot(track)
    expect(s).toMatchObject({ title: 'Holocene', artist: 'Bon Iver', bpm: 72, stage: 'shift', spotify_id: 'abc' })
    expect(s).not.toHaveProperty('lyric_text')
    expect(s).not.toHaveProperty('features')
  })

  it('rebuilds a playlist from a saved session, in order', () => {
    const session = {
      session_id: 's1', created_at: '2026-12-01T10:00:00Z', goal: 'Calm', pre_valence: -0.4, pre_arousal: 0.6,
      items: [
        { position: 1, song_id: 8, explanation: 'second', track: { title: 'B', artist: 'Y', duration_min: 3 } },
        { position: 0, song_id: 7, explanation: 'first', track: snapshot(track) },
      ],
    }
    const r = resultFromSession(session)
    expect(r.playlist.map((t) => t.explanation)).toEqual(['first', 'second'])
    expect(r.playlist[0].title).toBe('Holocene')
    expect(r.start).toEqual([-0.4, 0.6])
    expect(r.goal).toEqual([0.4, -0.4])
    expect(r).toMatchObject({ goalName: 'Calm', savedAt: '2026-12-01T10:00:00Z' })
  })

  it('older sessions without track details fall back to the catalog, then to a placeholder', () => {
    const session = { goal: 'Sleep', pre_valence: 0, pre_arousal: 0, items: [
      { position: 0, song_id: 1, explanation: 'a' }, { position: 1, song_id: 99, explanation: 'b' }] }
    const r = resultFromSession(session, [{ song_id: 1, title: 'From catalog', artist: 'Z', bpm: 60, duration_min: 4 }])
    expect(r.playlist.map((t) => t.title)).toEqual(['From catalog', 'Unknown track'])
    expect(r.playlist.map((t) => t.stage)).toEqual(['match', 'shift'])
  })

  it('a session that stopped at the crisis screen has no playlist to open', () => {
    expect(resultFromSession({ goal: 'Calm', pre_valence: 0, pre_arousal: 0, items: [] })).toBeNull()
  })

  it('lists sessions newest first with their length and artists', () => {
    const rows = historyRows([
      { created_at: '2026-11-01T00:00:00Z', items: [] },
      { created_at: '2026-12-01T00:00:00Z', items: [{ track: { artist: 'A', duration_min: 3 } }, { track: { artist: 'B', duration_min: 4 } }] },
    ])
    expect(rows.map((r) => r.session.created_at)).toEqual(['2026-12-01T00:00:00Z', '2026-11-01T00:00:00Z'])
    expect(rows[0]).toMatchObject({ tracks: 2, minutes: 7, artists: ['A', 'B'] })
  })
})
