// Mirrors src/tmr/scoring.py. Part of FR-3 (score candidate songs).
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))

/**
 * UT-2: how calming a song is, -1..+1. Never modifies the song.
 * With lyrics:  0.4*(-arousal) + 0.3*tempo + 0.3*lyric (llm_valence, else lyric_valence)
 * Instrumental: 0.5*(-arousal) + 0.5*tempo
 * tempo = +1 at 50 BPM, falling to -1 at 150 BPM or faster.
 */
export function calmScore(song) {
  const arousal = song.est_arousal ?? song.muse_arousal
  const arousalTerm = -arousal
  const tempoTerm = 1 - 2 * clamp((song.bpm - 50) / 100, 0, 1)
  // Claude's reading of the lyrics when present (it catches irony and
  // storytelling), else the emotion classifier's.
  const lyric = song.llm_valence ?? song.lyric_valence
  const score = lyric == null
    ? 0.5 * arousalTerm + 0.5 * tempoTerm
    : 0.4 * arousalTerm + 0.3 * tempoTerm + 0.3 * lyric
  return clamp(score, -1, 1)
}

/** Lowercase, with hyphens/underscores as spaces, so "Hip-Hop" and "hip hop" agree. */
export const normGenre = (g) => String(g || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()

/** Genre match 0..1: 1 if the song's genre is one the user picked. Genre is a
 * single TEXT field in the schema, so this is a substring match either way
 * ("indie rock" matches a picked "rock", and the other way round). A song with
 * no known genre never matches (it used to match everything). */
export function genreMatch(song, genres) {
  if (!genres || genres.length === 0) return 0
  const g = normGenre(song.genre)
  if (!g || g === 'unknown') return 0
  return genres.some((raw) => {
    const x = normGenre(raw)
    return x && (g.includes(x) || x.includes(g))
  }) ? 1 : 0
}

/** Lead artist of a song, lowercased: the key for artist variety. */
export const leadArtist = (song) => String(song.artist || '').split(/,| feat\.| ft\.| & /i)[0].toLowerCase().trim()

/** Does the song belong to one of the artists the user picked (names, case-insensitive)? */
export function artistMatch(song, artists) {
  if (!artists || artists.length === 0) return 0
  const credited = String(song.artist || '').toLowerCase().split(/,| feat\.| ft\.| & /i).map((a) => a.trim())
  return artists.some((a) => a && credited.includes(String(a).toLowerCase().trim())) ? 1 : 0
}
