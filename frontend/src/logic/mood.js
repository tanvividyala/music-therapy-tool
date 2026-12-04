// Mirrors src/tmr/mood_model.py (learned mood model, FR-3). Keep the two in sync.
// The notebook fits a ridge regression and exports it as plain coefficients
// (catalog.json meta.mood_model), so the browser can score any track with
// ReccoBeats audio features, such as tracks from the user's Spotify listening,
// with the same model that scored the catalog.
//
// meta.mood_model_no_llm is the fallback ridge, trained without Claude's
// inputs. Every training song with lyrics had Claude scores, so when Claude is
// unavailable (no key, out of credits) chooseModel() uses the fallback for songs
// that have lyric scores but no Claude scores.
const clamp = (x, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x))
const unit = (x) => 2 * Number(x) - 1 // 0..1 feature -> -1..+1
// -21.5 dB -> -1 and -3.5 dB -> +1 (5th-95th percentile of ReccoBeats loudness).
const loudnessUnit = (db) => clamp((Number(db) + 12.5) / 9)

export const AUDIO_FEATURES = ['energy', 'valence', 'danceability', 'acousticness', 'instrumentalness', 'loudness', 'speechiness', 'mode']
export const EMOTIONS = ['joy', 'surprise', 'neutral', 'sadness', 'fear', 'anger', 'disgust']

const num = (x) => {
  if (x == null || x === '') return null
  const n = Number(x)
  return Number.isNaN(n) ? null : n
}

/** First of `genres` (most common first) the song's genre contains, else 'other'. */
export function genreBucket(genre, genres) {
  const g = String(genre || '').toLowerCase().trim() || 'unknown'
  return genres.find((name) => g.includes(name)) ?? 'other'
}

/**
 * Model inputs for one song, keyed like the exported columns. song: audio
 * features by name, plus optional lyric_valence, lyric_arousal, emotions
 * ({emotion: prob}), llm_valence, llm_arousal and genre. Missing parts are 0
 * with a has_* flag, exactly as in Python.
 */
export function featureRow(song, genres) {
  const row = {}
  const audio = Object.fromEntries(AUDIO_FEATURES.map((f) => [f, num(song[f])]))
  row.has_audio = audio.energy != null ? 1 : 0
  for (const f of AUDIO_FEATURES) row[`audio_${f}`] = audio[f] ?? 0

  const lv = num(song.lyric_valence)
  const la = num(song.lyric_arousal)
  const hasLyrics = lv != null && la != null
  row.has_lyrics = hasLyrics ? 1 : 0
  row.lyric_valence = hasLyrics ? lv : 0
  row.lyric_arousal = hasLyrics ? la : 0
  const emotions = song.emotions || {}
  for (const e of EMOTIONS) {
    const p = num(emotions[e] ?? song[`emo_${e}`])
    row[`emo_${e}`] = hasLyrics && p != null ? p : 0
  }

  const yv = num(song.llm_valence)
  const ya = num(song.llm_arousal)
  const hasLlm = yv != null && ya != null
  row.has_llm = hasLlm ? 1 : 0
  row.llm_valence = hasLlm ? yv : 0
  row.llm_arousal = hasLlm ? ya : 0

  const bucket = genreBucket(song.genre, genres)
  for (const g of [...genres, 'other']) row[`genre_${g}`] = bucket === g ? 1 : 0
  return row
}

const hasPair = (s, a, b) => num(s[a]) != null && num(s[b]) != null

/**
 * The model for this song: the Claude-free fallback when it has lyric scores
 * but no Claude scores (and a fallback exists), else model. Mirrors
 * tmr.mood_model.choose_model.
 */
export function chooseModel(song, model, fallback = null) {
  if (fallback && hasPair(song, 'lyric_valence', 'lyric_arousal') && !hasPair(song, 'llm_valence', 'llm_arousal')) return fallback
  return model
}

// Audio intensity index, mirroring tmr.mood_model.audio_arousal_raw. Missing
// loudness/acousticness use the catalog means.
const AUDIO_AROUSAL_WEIGHTS = { energy: 0.5, loudness: 0.3, acousticness: -0.2 }
const AUDIO_DEFAULTS = { energy: 0.575, loudness: -10.15, acousticness: 0.338 }

export function audioArousalRaw(song) {
  if (num(song.energy) == null) return null
  const get = (k) => num(song[k]) ?? AUDIO_DEFAULTS[k]
  const w = AUDIO_AROUSAL_WEIGHTS
  return w.energy * unit(get('energy')) + w.loudness * loudnessUnit(get('loudness')) + w.acousticness * unit(get('acousticness'))
}

/**
 * Final arousal (tmr.mood_model.blend_arousal): settings.share of the audio
 * intensity index, scaled to the model's spread and centered at 0, plus the
 * rest from the ridge. MuSe arousal comes from listener tags, so the ridge
 * alone leans on genre; this anchors arousal in how intense the music sounds.
 * No settings (older catalog.json) or no audio: the ridge's arousal unchanged.
 */
export function blendArousal(learned, song, settings, spread) {
  const raw = audioArousalRaw(song)
  if (!settings || raw == null || learned == null) return learned
  const audio = clamp(((raw - settings.mean) / (settings.std || 1)) * spread)
  return clamp(settings.share * audio + (1 - settings.share) * learned)
}

/**
 * Returns [valence, arousal], each in [-1, 1], or null when there is no model
 * or the song has no audio features. model = catalog.json meta.mood_model.
 * Never modifies the song.
 */
export function estimateMood(song, model) {
  if (!model || num(song.energy) == null) return null
  const row = featureRow(song, model.genres)
  const x = model.columns.map((c) => row[c] ?? 0)
  const [v, a] = [0, 1].map((t) => {
    const raw = model.intercept[t] + model.coef[t].reduce((s, c, i) => s + c * x[i], 0)
    return clamp(model.center[t] + ((raw - model.raw_mean[t]) / (model.raw_std[t] || 1)) * model.spread)
  })
  return [v, blendArousal(a, song, model.audio_arousal, model.spread)]
}

/**
 * How loud and intense a track feels, -1 (soft) .. +1 (loud), for the
 * questionnaire's soft/loud texture tag. Uses ReccoBeats loudness and energy
 * when present; otherwise falls back to the song's arousal estimate.
 */
export function intensity(song) {
  if (song.loudness != null && song.energy != null) return clamp(0.5 * loudnessUnit(song.loudness) + 0.5 * unit(song.energy))
  return song.intensity ?? song.arousal ?? song.est_arousal ?? 0
}
