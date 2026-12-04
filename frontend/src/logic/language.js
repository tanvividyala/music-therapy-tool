// FR-3: keep playlists to English-language songs (spec section 5: the target
// is English songs; the lyric and mood models are trained on them).
//
// Two signals:
// 1. The lyrics service read the lyrics and said they are not English
//    (status 'non_english'). Definitive, but only for songs it has checked.
// 2. Before that, a cheap guess from the title and lead artist: letters from
//    a non-Latin script (Hangul, kana, Han, Cyrillic, Arabic, ...) mean the
//    song is almost certainly not in English. Symbols and accented Latin
//    letters (Beyoncé, Sigur Rós) don't count, so this misses Spanish or
//    French songs; the lyrics service catches those.

// A letter (\p{L}) that is not in the Latin script.
const NON_LATIN_LETTER = /(?=\p{L})\P{Script=Latin}/u

/** True if the song's title or artist is written in a non-Latin script. */
export function nonLatinScript(song) {
  return NON_LATIN_LETTER.test(song.title || '') || NON_LATIN_LETTER.test(song.artist || '')
}

/** True if the song is known or very likely to be non-English. */
export function nonEnglish(song) {
  return song.lyricStatus === 'non_english' || nonLatinScript(song)
}
