// The one place the UI asks for a playlist. It runs the ported logic in the
// browser on the exported catalog (or the mock catalog as a fallback). Later,
// swap the body for a fetch() to a Python backend and keep the same return shape.
import { LENGTH_TOLERANCE_MIN, ROUTES } from '../config.js'
import { loadCatalog, withMood } from './catalog.js'
import { distance, distToPath, explain, orderPlaylist, routePath } from './planner.js'
import { artistMatch, calmScore, genreMatch, leadArtist } from './scoring.js'
import { chooseModel, estimateMood, intensity } from './mood.js'
import { nonEnglish } from './language.js'

// Distance from a song to the straight segment start -> goal in mood space.
function distToSegment(song, a, b) {
  const [px, py] = [song.valence, song.arousal]
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
  const len2 = dx * dx + dy * dy || 1
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2))
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy))
}

const RECENT_PENALTY = 0.5

const clampUnit = (x) => Math.max(-1, Math.min(1, x))

/** Apply the user's own mood feedback for this song (storage.getNudges), if any. */
function nudged(song, nudges) {
  const n = nudges?.[song.song_id]
  if (!n || (!n[0] && !n[1])) return song
  const valence = clampUnit(song.valence + n[0])
  const arousal = clampUnit(song.arousal + n[1])
  return { ...song, valence, arousal, est_arousal: arousal, nudged: true }
}

// FR-3 live lyrics: songs per request (the lyrics server's MAX_TRACKS) and the
// most requests one playlist makes: the first shortlist, then gap-closing passes.
const LYRIC_BATCH = 40
const LYRIC_PASSES = 6
// Requests sent at once in a pass (the server scores each with 10 workers).
const LYRIC_PARALLEL = 2

// FR-3 playlist check: Claude reads the finished playlist in one call and flags
// songs that don't fit their stage; the planner re-runs without them. At most
// VERIFY_ROUNDS calls (the second checks only the replacements), and only
// while VERIFY_MIN_MS remain before verifyDeadlineMs (NFR-1: 60 s in all).
const VERIFY_ROUNDS = 2
const VERIFY_MIN_MS = 5000
// Quality bonus for songs Claude already approved, so a rebuild swaps only the
// misfits' slots instead of redrawing the whole playlist.
const KEEP_BONUS = 1
const idOf = (s) => s.spotify_id || s.song_id

/** A mood point in words, for the playlist check's goal line. */
function moodWords([v, a]) {
  const feel = v < -0.3 ? 'unpleasant' : v > 0.3 ? 'pleasant' : 'neutral'
  const energy = a < -0.3 ? 'low energy' : a > 0.3 ? 'high energy' : 'moderate energy'
  return `${feel}, ${energy}`
}

/**
 * Swap each misfit, in place, for the unused song nearest its mood point (and
 * within SWAP_REACH of it, from the same filtered pool the planner drew on) whose distance to the goal lies between its neighbours' (so the iso order
 * holds, FR-3), preferring a different artist from its neighbours. Approved
 * songs all stay. null = an end song is a misfit, no candidate fits a slot, or
 * the length leaves NFR-5's tolerance: the caller rebuilds the playlist instead.
 */
const SWAP_REACH = 0.35
export function swapMisfits(built, misfitIds, exclude, length) {
  const { start, goal } = built
  const candidates = built.swapPool || built.candidates
  const out = [...built.playlist]
  const used = new Set(out.map(idOf))
  for (let i = 0; i < out.length; i++) {
    const bad = out[i]
    if (!misfitIds.has(idOf(bad))) continue
    if (i === 0 || i === out.length - 1) return null // the ends anchor the iso path: re-plan
    const [a, b] = [distance(out[i - 1], goal), distance(out[i + 1], goal)]
    const [lo, hi] = [Math.min(a, b), Math.max(a, b)]
    const near = new Set([leadArtist(out[i - 1]), leadArtist(out[i + 1])])
    const at = [bad.valence, bad.arousal]
    const cost = (c) => distance(c, at) + (near.has(leadArtist(c)) ? 0.1 : 0)
    const pick = candidates
      .filter((c) => !used.has(idOf(c)) && !exclude.has(idOf(c)) && distance(c, at) <= SWAP_REACH && distance(c, goal) >= lo && distance(c, goal) <= hi)
      .sort((x, y) => cost(x) - cost(y))[0]
    if (!pick) return null
    used.add(idOf(pick))
    out[i] = { ...pick, stage: bad.stage, explanation: explain(pick, bad.stage, start, goal) }
  }
  if (Math.abs(minutes(out) - length) > LENGTH_TOLERANCE_MIN) return null
  return { ...built, playlist: out }
}

const mergeFlags = (...all) => [...new Set(all.flatMap((f) => String(f || '').split(',')).filter(Boolean))].sort().join(',')

/**
 * Lyrics classified: the song has lyric scores (emotion classifier or Claude).
 * Catalog songs carry them from the notebook; the user's songs once the lyrics
 * service has read them. Unscored songs (not on Genius, non-English, never
 * checked, instrumental) are left out whenever enough classified music remains.
 */
export const lyricsClassified = (s) => s.lyric_valence != null || s.llm_valence != null

// Variety: one copy of each song. "Song - Remastered 2011", "Song (Live)" and
// "Song" by the same lead artist are the same song; the first one seen (the
// user's own copy, since personal songs lead the pool) is kept.
const songKey = (s) => `${String(s.title || '').toLowerCase().replace(/\s+-\s+.*$/, '').replace(/[([].*?[)\]]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()}|${leadArtist(s)}`
export function dedupeSongs(songs) {
  const seen = new Set()
  return songs.filter((s) => {
    const k = songKey(s)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

const artistNames = (artists) => (artists || []).map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean)

/** FR-3 taste match, 0 or 1: one of the user's chosen genres or chosen artists. */
const tasteMatch = (s, answers) => Math.max(genreMatch(s, answers.genres || []), artistMatch(s, artistNames(answers.artists)))

const minutes = (songs) => songs.reduce((s, x) => s + x.duration_min, 0)

// Texture tag soft/loud: keep songs on that side of the middle, with a small
// overlap so mid-intensity songs can serve either choice.
function loudnessFilter(choice) {
  if (choice === 'soft') return (s) => intensity(s) <= 0.1
  if (choice === 'loud') return (s) => intensity(s) >= -0.1
  return null
}

/** Narrow the pool to songs near the route (planner.routePath), widening until there is enough music. */
function corridor(pool, path, length) {
  for (let w = 0.3; w <= 3; w += 0.15) {
    const near = pool.filter((s) => distToPath(s, path) <= w)
    if (minutes(near) >= length * 1.3) return near
  }
  return pool
}

// How close the pool must come to the start and goal moods before we trust it
// to carry the whole iso path on its own. Tight, so the playlist really opens
// at the user's mood and ends at the goal rather than somewhere near them.
const REACH = 0.15

const nearest = (pool, point) => pool.reduce((m, s) => Math.min(m, Math.hypot(s.valence - point[0], s.arousal - point[1])), Infinity)

/** Personal songs in the order the user's familiarity answer asks for (texture step 4). */
function personalTiers(personal, familiarity) {
  const top = personal.filter((s) => s.source === 'top')
  const saved = personal.filter((s) => s.source === 'saved')
  const artist = personal.filter((s) => s.source === 'artist')
  const genre = personal.filter((s) => s.source === 'genre')
  const similar = personal.filter((s) => s.source === 'similar')
  if (familiarity === 'familiar') return [top, saved, artist, [...genre, ...similar]]
  if (familiarity === 'new') return [[...similar, ...genre], artist] // new artists like theirs, and in genres they like
  return [personal]
}

// Looser reach accepted once the user's music has been searched as far as it goes.
const LOOSE_REACH = 0.2
// Catalog songs added at each end when the user's music doesn't reach it.
const END_FILL = 3

const nearestSongs = (pool, point, n) =>
  [...pool].sort((x, y) => Math.hypot(x.valence - point[0], x.arousal - point[1]) - Math.hypot(y.valence - point[0], y.arousal - point[1])).slice(0, n)

/** Does a catalog song fit the user's taste: one of their artists, or one of their genres? */
function matchesTaste(song, taste) {
  if (!taste) return false
  if (artistMatch(song, taste.artists)) return true
  return genreMatch(song, taste.genres || []) === 1
}

const credited = (s) => String(s.artist || '').toLowerCase().split(/,| feat\.| ft\.| & /i).map((a) => a.trim()).filter(Boolean)

/**
 * Catalog (test set) songs allowed into a playlist: only a song the user's
 * listening already holds, or one by an artist from their listening or an
 * artist similar to theirs. Genre alone is not enough. Artists come from their
 * own tracks (top, saved), their favourite artists (taste.artists), songs by
 * those artists, and similar-artist songs; genre-search songs don't count.
 */
export function inListening(catalog, personal, taste) {
  const theirs = personal.filter((s) => s.source !== 'genre')
  const ids = new Set(personal.map((s) => s.spotify_id).filter(Boolean))
  const keys = new Set(personal.map(songKey))
  const artists = new Set([...theirs.flatMap(credited), ...(taste?.artists || []).map((a) => String(a).toLowerCase().trim())])
  return catalog.filter((s) => (s.spotify_id && ids.has(s.spotify_id)) || keys.has(songKey(s)) || credited(s).some((a) => artists.has(a)))
}

/**
 * Build the candidate pool from the user's own songs first (tiers in the order
 * their familiarity answer asks for). covered = their songs reach the start and
 * goal moods with enough music, so no more searching is needed.
 * Only when their music can't get close does the catalog fill the gap, a
 * couple of songs per gap, marked gapFill so the explanation can say so.
 * catalogAll is already limited to songs and artists from their listening
 * (inListening).
 */
function blendPool(tiers, catalogAll, start, goal, length, tol, taste) {
  const mine = new Set(tiers.flat().map((s) => s.spotify_id))
  const catalog = catalogAll.filter((s) => !mine.has(s.spotify_id))
  let pool = []
  for (const tier of tiers) {
    pool = [...pool, ...tier]
    if (minutes(pool) >= length + tol && nearest(pool, start) <= REACH && nearest(pool, goal) <= REACH) return { pool, covered: true, filled: 0 }
  }

  const tasteful = catalog.filter((s) => matchesTaste(s, taste))
  const fill = []
  for (const point of [start, goal]) {
    const have = nearest(pool, point)
    if (have <= LOOSE_REACH) continue // close enough: keep it all theirs
    // The catalog songs nearest this end that get closer than the user's own,
    // taste-matched ones when they reach about as close as any.
    const dist = (x) => Math.hypot(x.valence - point[0], x.arousal - point[1])
    const near = (list) => nearestSongs(list, point, END_FILL).filter((x) => dist(x) < have)
    const best = near(catalog)
    const liked = near(tasteful).filter((x) => !best.length || dist(x) <= dist(best[0]) + LOOSE_REACH / 2)
    fill.push(...(liked.length ? liked : best))
  }
  // Not enough minutes even so: top up along the path, taste-matched first.
  for (const source of [tasteful, catalog]) {
    if (minutes(pool) + minutes(fill) >= length + tol) break
    const used = new Set(fill.map((s) => s.song_id))
    const along = source.filter((s) => !used.has(s.song_id)).sort((x, y) => distToSegment(x, start, goal) - distToSegment(y, start, goal))
    for (const s of along) {
      if (minutes(pool) + minutes(fill) >= length + tol) break
      fill.push(s)
    }
  }
  return { pool: [...pool, ...fill.map((s) => ({ ...s, gapFill: true }))], covered: false, filled: fill.length }
}

/**
 * FR-3 / NFR-1 / NFR-5. answers = { mood: [v, a], goal, length, texture, genres }
 * options.personal = songs from the user's Spotify listening (spotify.tasteExplorer).
 * options.rand = random source (e.g. Math.random) for variety between sessions; null = deterministic.
 * options.recent = song_ids from the user's recent sessions, picked less often.
 * options.recentArtists = lead artists (lowercase) from recent sessions, drawn last among near-equal songs.
 * options.nudges = { song_id: [dValence, dArousal] }, the user's mood feedback (storage.getNudges).
 * options.onStage(stage) = progress for the load screen: 'lyrics', then 'ordering'.
 * options.totalBudgetMs = stop lyric passes after this long (NFR-1: playlist within 60 s).
 * options.verify(goal, playlist, { timeoutMs }) = Claude's check of the finished
 * playlist (lyrics.verifyPlaylist): { spotify_id: { fits, mood_tags, lyric_theme, flags } }.
 * options.verifyDeadlineMs = no check starts after this long; leaves the rest of the 60 s.
 * result.check = { rounds, checked, replaced, unchecked, offline } when verify is given.
 * result.lyrics = { asked, scored, offline, passes, unchecked, unread }: unchecked = the
 * user's songs in the playlist never sent for lyric scoring (budget ran out);
 * unread = sent, but Genius had no usable lyrics (not found, non-English, error).
 * options.startedAt = performance.now() when the questionnaire was submitted, so the
 * budgets (and elapsedMs) include work done before this call (NFR-1 counts from submission).
 * Every outside call (expand, scoreLyrics, verify) has a hard deadline inside the budget,
 * so a service that never answers can't push the playlist past 60 s.
 * Returns { playlist, start, goal, elapsedMs, catalogSource, catalogSize, personalSize, ... }.
 */
/** NFR-1: resolve to `fallback` if `promise` hasn't settled by `deadline`
 * (a performance.now() time), so a hung service can't hold the playlist. */
export function withDeadline(promise, deadline, fallback) {
  const ms = Math.max(0, deadline - performance.now())
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })
  return Promise.race([Promise.resolve(promise).catch(() => fallback), late]).finally(() => clearTimeout(timer))
}

export const NFR1_LIMIT_MS = 60000

export async function generatePlaylist(answers, { personal = [], scoreLyrics = null, expand = null, taste = null, budgetMs = 35000, totalBudgetMs = 40000, verify = null, verifyDeadlineMs = 56000, startedAt = null, rand = null, recent = [], recentArtists = [], nudges = null, onStage = () => {} } = {}) {
  const t0 = startedAt ?? performance.now()
  let lyrics = { asked: 0, scored: 0, offline: false }
  const vary = { rand, recent: new Set(recent), recentArtists: new Set(recentArtists), nudges }
  let first = await buildPlaylist(answers, personal, taste, vary)

  // Keep searching the user's listening until their songs cover the path, or
  // there is nothing left to search, or the time budget (NFR-1) runs out.
  let rounds = 0
  while (!first.covered && expand && performance.now() - t0 < budgetMs) {
    const added = await withDeadline(expand(), t0 + budgetMs, null)
    if (added == null) break
    rounds++
    if (!added.length) continue
    personal = [...personal, ...added]
    first = await buildPlaylist(answers, personal, taste, vary)
  }

  // FR-3 live lyrics: score as many of the user's songs along the path as the
  // time budget allows, nearest the path first, then rebuild with lyrics
  // required. Unclassified songs (never checked, no lyrics found) stay out of
  // the playlist, and classified catalog songs fill what they leave, so the
  // playlist is as lyric-classified as the music allows.
  const strict = { ...vary, requireLyrics: true }
  if (scoreLyrics && personal.length) {
    const asked = new Set() // sent this request: never re-sent, so the loop always ends
    const maxBpm = ROUTES[answers.goal].maxBpm
    // The user's songs not yet sent, in the order their familiarity answer
    // uses them (so "New" scores new artists first, and never spends requests
    // on top tracks it won't use), nearest the start -> goal path first.
    const rank = new Map()
    personalTiers(personal, answers.texture?.familiarity).forEach((t, i) => t.forEach((s) => rank.has(s.spotify_id) || rank.set(s.spotify_id, i)))
    const queue = () => personal.map(withMood)
      .filter((s) => s.source && rank.has(s.spotify_id) && !s.lyricsChecked && !asked.has(s.spotify_id) && !nonEnglish(s) && (maxBpm == null || s.bpm <= maxBpm))
      .sort((x, y) => rank.get(x.spotify_id) - rank.get(y.spotify_id) || distToPath(x, first.path) - distToPath(y, first.path))
    lyrics = { ...lyrics, passes: 0 }
    // One pass = up to `requests` requests to the lyrics server at once, then
    // a rebuild. False = no answer (server offline).
    const pass = async (requests) => {
      const songs = queue().slice(0, requests * LYRIC_BATCH)
      if (!songs.length) return false
      songs.forEach((s) => asked.add(s.spotify_id))
      const timeoutMs = Math.max(1000, t0 + totalBudgetMs - performance.now())
      const batches = Array.from({ length: Math.ceil(songs.length / LYRIC_BATCH) }, (_, i) => songs.slice(i * LYRIC_BATCH, (i + 1) * LYRIC_BATCH))
      const results = await Promise.all(batches.map((batch) => withDeadline(scoreLyrics(batch, { timeoutMs }), t0 + totalBudgetMs, {})))
      const scores = Object.assign({}, ...results)
      lyrics.asked += songs.length
      lyrics.scored += Object.values(scores).filter((x) => x.status === 'scored').length
      lyrics.passes += batches.length
      if (Object.keys(scores).length === 0) return false
      personal = withLyrics(personal, scores, first.catalog.meta?.mood_model, first.catalog.meta?.mood_model_no_llm)
      first = await buildPlaylist(answers, personal, taste, strict)
      return true
    }
    if (queue().length) {
      onStage('lyrics')
      // A single request first, so an offline server costs one call.
      lyrics.offline = !(await pass(1))
      // Keep scoring further along the queue until the user's classified songs
      // reach both ends of the path, or the passes or the time budget run out.
      while (!lyrics.offline && !first.ownCovered && lyrics.passes < LYRIC_PASSES && performance.now() - t0 < totalBudgetMs) {
        if (!(await pass(Math.min(LYRIC_PARALLEL, LYRIC_PASSES - lyrics.passes)))) break
      }
    }
  }
  first = await buildPlaylist(answers, personal, taste, strict)
  if (scoreLyrics && personal.length && lyrics.passes != null) {
    const mine = first.playlist.filter((s) => s.source)
    lyrics.unchecked = mine.filter((s) => !s.lyricsChecked).length
    lyrics.unread = mine.filter((s) => s.lyricsChecked && s.lyricStatus && !['scored', 'instrumental'].includes(s.lyricStatus)).length
  }

  // FR-3 playlist check: one Claude call reads the finished playlist. Songs
  // that clearly don't fit their stage (or touch on self-harm) are excluded
  // and the planner re-runs, so ordering and length rules still hold; songs
  // Claude approved are kept where they can be. The replacements get one more
  // check. Claude offline or out of time: the playlist is shown unchecked.
  let check = null
  const verdicts = new Map()
  if (verify && first.playlist.length) {
    onStage('checking')
    check = { rounds: 0, checked: 0, replaced: 0, unchecked: 0, offline: false }
    const route = ROUTES[answers.goal]
    const goalText = { name: answers.goal, start: moodWords(answers.mood), end: route.endLabel }
    const exclude = new Set()
    const keep = new Set()
    for (let round = 0; round < VERIFY_ROUNDS; round++) {
      const fresh = first.playlist.filter((t) => t.spotify_id && !verdicts.has(t.spotify_id))
      const timeoutMs = t0 + verifyDeadlineMs - performance.now()
      if (!fresh.length || timeoutMs < VERIFY_MIN_MS) break
      const got = await withDeadline(verify(goalText, first.playlist, { timeoutMs }), t0 + verifyDeadlineMs, {})
      check.rounds++
      if (!got || !Object.keys(got).length) {
        check.offline = round === 0
        break
      }
      // First verdict wins: a song approved once isn't re-judged next round.
      for (const [id, v] of Object.entries(got)) if (!verdicts.has(id)) verdicts.set(id, v)
      const misfits = fresh.filter((t) => verdicts.get(t.spotify_id)?.fits === false)
      fresh.filter((t) => verdicts.get(t.spotify_id)?.fits).forEach((t) => keep.add(idOf(t)))
      if (!misfits.length) break
      misfits.forEach((t) => exclude.add(idOf(t)))
      check.replaced += misfits.length
      first = swapMisfits(first, new Set(misfits.map(idOf)), exclude, answers.length)
        || await buildPlaylist(answers, personal, taste, { ...strict, exclude, keep })
    }
    check.checked = first.playlist.filter((t) => verdicts.has(t.spotify_id)).length
    check.unchecked = first.playlist.length - check.checked
  }

  onStage('ordering')
  const { start, goal, catalog } = first
  // Claude's mood tags and theme go on the songs it checked (shown above the explanation).
  const playlist = first.playlist.map((t) => {
    const v = verdicts.get(t.spotify_id)
    if (!v) return t
    return { ...t, mood_tags: v.mood_tags?.length ? v.mood_tags : t.mood_tags, lyric_theme: v.lyric_theme || t.lyric_theme || null, flags: mergeFlags(t.flags, v.flags), checked: true }
  })
  return {
    playlist, start, goal, elapsedMs: performance.now() - t0, check,
    catalogSource: catalog.source, catalogSize: catalog.songs.length, learnedModel: catalog.meta?.learned_model || null,
    personalSize: personal.length, fromYou: playlist.filter((t) => t.source).length, lyrics,
    search: { rounds, covered: first.covered, filled: playlist.filter((t) => t.gapFill).length },
    classified: playlist.filter(lyricsClassified).length,
  }
}

/**
 * Fold live lyric scores (classifier; Claude's on older cached songs) into personal songs, re-run the
 * mood model on them, and drop self-harm themes. model = catalog meta.mood_model;
 * without it the lyric fields are kept but the mood is left as it was.
 * fallback = meta.mood_model_no_llm, used for songs Claude didn't score.
 */
export function withLyrics(personal, scores, model, fallback = null) {
  return personal.flatMap((s) => {
    const r = scores[s.spotify_id]
    if (!r) return [s]
    if ((r.flags || '').includes('self_harm')) return []
    // FR-3: the lyrics service read non-English lyrics: drop the song.
    if (r.status === 'non_english') return []
    // lyricsChecked = sent and answered (not re-sent); lyricStatus says whether
    // the lyrics were actually read ('scored') or not (not_found, error, ...).
    if (r.status === 'instrumental') return [{ ...s, instrumental: true, lyricsChecked: true, lyricStatus: r.status }]
    if (r.status !== 'scored') return [{ ...s, lyricsChecked: true, lyricStatus: r.status }]
    const lyric = {
      lyric_valence: r.lyric_valence, lyric_arousal: r.lyric_arousal, emotions: r.emotions,
      llm_valence: r.llm_valence, llm_arousal: r.llm_arousal,
    }
    const checked = { lyric_theme: r.lyric_theme || null, mood_tags: r.mood_tags || null, flags: r.flags, instrumental: false, lyricsChecked: true, lyricStatus: r.status }
    // No audio features to re-run the mood model on: keep the lyric scores
    // (the song still counts as classified) and its mood as it was.
    if (!s.features) return [{ ...s, ...lyric, ...checked }]
    const input = { ...s.features, genre: s.genre, ...lyric }
    const mood = estimateMood(input, chooseModel(input, model, fallback)) || s.mood
    return [withMood({ ...s, ...lyric, ...checked, mood })]
  })
}

// exclude = ids (spotify_id, else song_id) the playlist check rejected: never used.
// keep = ids it approved: preferred, so a rebuild keeps them where they fit.
async function buildPlaylist(answers, personal, taste, { rand = null, recent = new Set(), recentArtists = new Set(), requireLyrics = false, nudges = null, exclude = null, keep = null } = {}) {
  const route = ROUTES[answers.goal]
  const start = answers.mood // iso principle: start where the user actually is
  const goal = route.end
  const length = answers.length
  // The route through any waypoints (Release's peak), spec section 3.
  const path = routePath(start, goal, route.via)

  const catalog = await loadCatalog()
  // English-language songs only (spec section 5), catalog and the user's own.
  const allowed = (s) => !exclude?.has(idOf(s))
  const songs = catalog.songs.filter((s) => !nonEnglish(s) && allowed(s)).map((s) => nudged(s, nudges))

  // BPM is a hard filter (spec section 5).
  let pool = songs.filter((s) => route.maxBpm == null || s.bpm <= route.maxBpm)
  // With a listening history, catalog songs only when the song or its artist
  // (or a similar artist) is in it. No history at all (signed out / demo):
  // the catalog is all there is.
  if (personal.length) pool = inListening(pool, personal, taste)

  // FR-3 lyrics first: keep only songs whose lyrics have been classified, as
  // long as enough of them sit along the path. Skipped when the user asked
  // for instrumentals.
  const tex = answers.texture || {}
  const lyricsOnly = requireLyrics && tex.lyrics !== 'instrumental'
  if (lyricsOnly) {
    const f = pool.filter(lyricsClassified)
    if (minutes(corridor(f, path, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // Optional texture tag: lyrics vs instrumental. Only applied if enough music remains.
  if (tex.lyrics === 'instrumental' || tex.lyrics === 'lyrics') {
    const want = tex.lyrics === 'instrumental'
    const f = pool.filter((s) => (s.lyric_valence == null) === want)
    if (minutes(corridor(f, path, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // Soft or loud texture tag: soft filter, same rule.
  const loudness = loudnessFilter(tex.loudness)
  if (loudness) {
    const f = pool.filter(loudness)
    if (minutes(corridor(f, path, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // Genre and artist preference: soft filter, same rule. A song by an artist
  // the user picked stays even if its genre tag doesn't match.
  if (answers.genres?.length || answers.artists?.length) {
    const f = pool.filter((s) => tasteMatch(s, answers))
    if (minutes(corridor(f, path, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // The user's own songs lead (FR-3: familiar music, their genres); the
  // catalog fills in. Same BPM hard filter and lyrics/instrumental choice.
  const bpmOk = personal.map((s) => nudged(withMood(s), nudges)).filter((s) => !nonEnglish(s) && allowed(s) && (route.maxBpm == null || s.bpm <= route.maxBpm))
  const mine = bpmOk
  const mineTextured = tex.lyrics === 'instrumental' || tex.lyrics === 'lyrics'
    ? mine.filter((s) => s.instrumental === (tex.lyrics === 'instrumental'))
    : mine
  const mineLyrics = mineTextured.length ? mineTextured : mine
  const mineLoud = loudness ? mineLyrics.filter(loudness) : mineLyrics
  const ranked = personalTiers(mineLoud.length ? mineLoud : mineLyrics, tex.familiarity)
  // Lyrics first: within each familiarity tier, the user's lyric-classified
  // songs come before their unclassified ones, so unclassified songs are only
  // used when the classified ones (of that tier and those before it) can't
  // cover the path. They are a fallback, not dropped: songs fresh from
  // Spotify (new artists especially) have no lyric scores until the lyrics
  // service reads them, and may never get them (offline, not on Genius).
  const tiers = (lyricsOnly
    ? ranked.flatMap((t) => [t.filter(lyricsClassified), t.filter((s) => !lyricsClassified(s))])
    : ranked).filter((t) => t.length)
  let covered = tiers.length === 0 // nothing personal to search further for
  if (tiers.length) ({ pool, covered } = blendPool(tiers, pool, start, goal, length, LENGTH_TOLERANCE_MIN, taste))
  // The user's own classified songs reach both ends (the lyric loop stops then).
  const classifiedTiers = lyricsOnly ? tiers.filter((t) => lyricsClassified(t[0])) : tiers
  const ownCovered = classifiedTiers.length > 0 && (lyricsOnly
    ? blendPool(classifiedTiers, [], start, goal, length, LENGTH_TOLERANCE_MIN, taste).covered
    : covered)

  const unique = dedupeSongs(pool)
  const candidates = corridor(unique, path, length).map((s) => ({ ...s, calm_score: calmScore(s) }))
  // FR-3 scoring: within each slice of the path, prefer the song whose calm
  // score suits the direction of travel (calmer when the goal is lower energy
  // than now, livelier when it is higher) and that matches the user's genres.
  const direction = Math.sign(start[1] - goal[1]) // +1 calming, -1 energising
  // Variety: songs from the user's last few sessions lose RECENT_PENALTY, more
  // than the pick margin, so they only come back when nothing else fits.
  // The 0.3 taste term is the genre-match term, now also earned by a chosen artist.
  const quality = (s) => direction * s.calm_score + 0.3 * tasteMatch(s, answers) - (recent.has(s.song_id) ? RECENT_PENALTY : 0) + (keep?.has(idOf(s)) ? KEEP_BONUS : 0)
  const playlist = orderPlaylist(candidates, start, goal, length, { quality, rand, artistOf: leadArtist, recentArtists, via: route.via })
  // swapPool: every song that passed the filters, for the playlist check's in-place swaps.
  return { playlist, candidates, swapPool: unique, start, goal, path, catalog, covered, ownCovered }
}
