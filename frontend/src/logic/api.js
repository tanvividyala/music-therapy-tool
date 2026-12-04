// The one place the UI asks for a playlist. It runs the ported logic in the
// browser on the exported catalog (or the mock catalog as a fallback). Later,
// swap the body for a fetch() to a Python backend and keep the same return shape.
import { LENGTH_TOLERANCE_MIN, ROUTES } from '../config.js'
import { loadCatalog, withMood } from './catalog.js'
import { orderPlaylist } from './planner.js'
import { artistMatch, calmScore, genreMatch, leadArtist } from './scoring.js'
import { chooseModel, estimateMood, intensity } from './mood.js'

// Distance from a song to the straight segment start -> goal in mood space.
function distToSegment(song, a, b) {
  const [px, py] = [song.valence, song.arousal]
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
  const len2 = dx * dx + dy * dy || 1
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2))
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy))
}

const RECENT_PENALTY = 0.5

// FR-3 live lyrics: songs per request (the lyrics server's MAX_TRACKS) and the
// most requests one playlist makes: the first shortlist, then gap-closing passes.
const LYRIC_BATCH = 40
const LYRIC_PASSES = 4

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

/** Narrow the pool to songs near the path, widening until there is enough music. */
function corridor(pool, start, goal, length) {
  for (let w = 0.3; w <= 3; w += 0.15) {
    const near = pool.filter((s) => distToSegment(s, start, goal) <= w)
    if (minutes(near) >= length * 1.3) return near
  }
  return pool
}

// How close the pool must come to the start and goal moods before we trust it
// to carry the whole iso path on its own.
const REACH = 0.4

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
const LOOSE_REACH = 0.6

const nearestSongs = (pool, point, n) =>
  [...pool].sort((x, y) => Math.hypot(x.valence - point[0], x.arousal - point[1]) - Math.hypot(y.valence - point[0], y.arousal - point[1])).slice(0, n)

/** Does a catalog song fit the user's taste: one of their artists, or one of their genres? */
function matchesTaste(song, taste) {
  if (!taste) return false
  if (artistMatch(song, taste.artists)) return true
  return genreMatch(song, taste.genres || []) === 1
}

/**
 * Build the candidate pool from the user's own songs first (tiers in the order
 * their familiarity answer asks for). covered = their songs reach the start and
 * goal moods with enough music, so no more searching is needed.
 * Only when their music can't get close does the catalog fill the gap, taste-
 * matched first and a couple of songs per gap, marked gapFill so the
 * explanation can say so.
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
    if (nearest(pool, point) <= LOOSE_REACH) continue // close enough: keep it all theirs
    const near = (list) => nearestSongs(list, point, 2).filter((s) => Math.hypot(s.valence - point[0], s.arousal - point[1]) <= REACH)
    const picks = near(tasteful).length ? near(tasteful) : near(catalog)
    fill.push(...picks)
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
 * options.onStage(stage) = progress for the load screen: 'lyrics', then 'ordering'.
 * options.totalBudgetMs = stop lyric passes after this long (NFR-1: playlist within 60 s).
 * result.lyrics = { asked, scored, offline, passes, unchecked, unread }: unchecked = the
 * user's songs in the playlist never sent for lyric scoring (budget ran out);
 * unread = sent, but Genius had no usable lyrics (not found, non-English, error).
 * Returns { playlist, start, goal, elapsedMs, catalogSource, catalogSize, personalSize, ... }.
 */
export async function generatePlaylist(answers, { personal = [], scoreLyrics = null, expand = null, taste = null, budgetMs = 35000, totalBudgetMs = 55000, rand = null, recent = [], recentArtists = [], onStage = () => {} } = {}) {
  const t0 = performance.now()
  let lyrics = { asked: 0, scored: 0, offline: false }
  const vary = { rand, recent: new Set(recent), recentArtists: new Set(recentArtists) }
  let first = await buildPlaylist(answers, personal, taste, vary)

  // Keep searching the user's listening until their songs cover the path, or
  // there is nothing left to search, or the time budget (NFR-1) runs out.
  let rounds = 0
  while (!first.covered && expand && performance.now() - t0 < budgetMs) {
    const added = await expand()
    if (added == null) break
    rounds++
    if (!added.length) continue
    personal = [...personal, ...added]
    first = await buildPlaylist(answers, personal, taste, vary)
  }

  // FR-3 live lyrics: score the user's songs nearest the path, fold the scores
  // into their mood, drop self-harm themes, and rebuild.
  if (scoreLyrics && personal.length) {
    const asked = new Set() // sent this request: never re-sent, so the loop always ends
    const unchecked = (list) => list.filter((s) => s.source && !s.lyricsChecked && !asked.has(s.spotify_id))
    lyrics = { ...lyrics, passes: 0 }
    // One request to the lyrics server, then a rebuild. False = no answer.
    const pass = async (songs) => {
      songs.forEach((s) => asked.add(s.spotify_id))
      const timeoutMs = Math.max(1000, t0 + totalBudgetMs - performance.now())
      const scores = await scoreLyrics(songs, { timeoutMs })
      lyrics.asked += songs.length
      lyrics.scored += Object.values(scores).filter((x) => x.status === 'scored').length
      lyrics.passes++
      if (Object.keys(scores).length === 0) return false
      personal = withLyrics(personal, scores, first.catalog.meta?.mood_model, first.catalog.meta?.mood_model_no_llm)
      first = await buildPlaylist(answers, personal, taste, vary)
      return true
    }
    const shortlist = unchecked(first.candidates)
      .sort((a, b) => distToSegment(a, first.start, first.goal) - distToSegment(b, first.start, first.goal))
      .slice(0, LYRIC_BATCH)
    if (shortlist.length) {
      onStage('lyrics')
      lyrics.offline = !(await pass(shortlist))
      // Safety: dropping self-harm songs and moving moods can pull songs from
      // outside the shortlist into the rebuilt playlist, unchecked. Check
      // those and rebuild until every song of theirs in it has been checked,
      // or the passes or the time budget run out. Most hit the cache by now.
      while (!lyrics.offline && lyrics.passes < LYRIC_PASSES && performance.now() - t0 < totalBudgetMs) {
        const gap = unchecked(first.playlist)
        if (!gap.length || !(await pass(gap.slice(0, LYRIC_BATCH)))) break
      }
    }
    const mine = first.playlist.filter((s) => s.source)
    lyrics.unchecked = mine.filter((s) => !s.lyricsChecked).length
    lyrics.unread = mine.filter((s) => s.lyricsChecked && s.lyricStatus && !['scored', 'instrumental'].includes(s.lyricStatus)).length
  }
  onStage('ordering')
  const { playlist, start, goal, catalog } = first
  return {
    playlist, start, goal, elapsedMs: performance.now() - t0,
    catalogSource: catalog.source, catalogSize: catalog.songs.length, learnedModel: catalog.meta?.learned_model || null,
    personalSize: personal.length, fromYou: playlist.filter((t) => t.source).length, lyrics,
    search: { rounds, covered: first.covered, filled: playlist.filter((t) => t.gapFill).length },
  }
}

/**
 * Fold live lyric scores (classifier and Claude) into personal songs, re-run the
 * mood model on them, and drop self-harm themes. model = catalog meta.mood_model;
 * without it the lyric fields are kept but the mood is left as it was.
 * fallback = meta.mood_model_no_llm, used for songs Claude didn't score.
 */
export function withLyrics(personal, scores, model, fallback = null) {
  return personal.flatMap((s) => {
    const r = scores[s.spotify_id]
    if (!r) return [s]
    if ((r.flags || '').includes('self_harm')) return []
    // lyricsChecked = sent and answered (not re-sent); lyricStatus says whether
    // the lyrics were actually read ('scored') or not (not_found, error, ...).
    if (r.status === 'instrumental') return [{ ...s, instrumental: true, lyricsChecked: true, lyricStatus: r.status }]
    if (r.status !== 'scored' || !s.features) return [{ ...s, lyricsChecked: true, lyricStatus: r.status }]
    const lyric = {
      lyric_valence: r.lyric_valence, lyric_arousal: r.lyric_arousal, emotions: r.emotions,
      llm_valence: r.llm_valence, llm_arousal: r.llm_arousal,
    }
    const input = { ...s.features, genre: s.genre, ...lyric }
    const mood = estimateMood(input, chooseModel(input, model, fallback)) || s.mood
    return [withMood({
      ...s, ...lyric, lyric_theme: r.lyric_theme || null, mood_tags: r.mood_tags || null, flags: r.flags,
      instrumental: false, lyricsChecked: true, lyricStatus: r.status, mood,
    })]
  })
}

async function buildPlaylist(answers, personal, taste, { rand = null, recent = new Set(), recentArtists = new Set() } = {}) {
  const route = ROUTES[answers.goal]
  const start = answers.mood // iso principle: start where the user actually is
  const goal = route.end
  const length = answers.length

  const catalog = await loadCatalog()
  const songs = catalog.songs

  // BPM is a hard filter (spec section 5).
  let pool = songs.filter((s) => route.maxBpm == null || s.bpm <= route.maxBpm)

  // Optional texture tag: lyrics vs instrumental. Only applied if enough music remains.
  const tex = answers.texture || {}
  if (tex.lyrics === 'instrumental' || tex.lyrics === 'lyrics') {
    const want = tex.lyrics === 'instrumental'
    const f = pool.filter((s) => (s.lyric_valence == null) === want)
    if (minutes(corridor(f, start, goal, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // Soft or loud texture tag: soft filter, same rule.
  const loudness = loudnessFilter(tex.loudness)
  if (loudness) {
    const f = pool.filter(loudness)
    if (minutes(corridor(f, start, goal, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // Genre and artist preference: soft filter, same rule. A song by an artist
  // the user picked stays even if its genre tag doesn't match.
  if (answers.genres?.length || answers.artists?.length) {
    const f = pool.filter((s) => tasteMatch(s, answers))
    if (minutes(corridor(f, start, goal, length)) >= length + LENGTH_TOLERANCE_MIN) pool = f
  }

  // The user's own songs lead (FR-3: familiar music, their genres); the
  // catalog fills in. Same BPM hard filter and lyrics/instrumental choice.
  const mine = personal.map(withMood).filter((s) => route.maxBpm == null || s.bpm <= route.maxBpm)
  const mineTextured = tex.lyrics === 'instrumental' || tex.lyrics === 'lyrics'
    ? mine.filter((s) => s.instrumental === (tex.lyrics === 'instrumental'))
    : mine
  const mineLyrics = mineTextured.length ? mineTextured : mine
  const mineLoud = loudness ? mineLyrics.filter(loudness) : mineLyrics
  const tiers = personalTiers(mineLoud.length ? mineLoud : mineLyrics, tex.familiarity).filter((t) => t.length)
  let covered = tiers.length === 0 // nothing personal to search further for
  if (tiers.length) ({ pool, covered } = blendPool(tiers, pool, start, goal, length, LENGTH_TOLERANCE_MIN, taste))

  const candidates = corridor(dedupeSongs(pool), start, goal, length).map((s) => ({ ...s, calm_score: calmScore(s) }))
  // FR-3 scoring: within each slice of the path, prefer the song whose calm
  // score suits the direction of travel (calmer when the goal is lower energy
  // than now, livelier when it is higher) and that matches the user's genres.
  const direction = Math.sign(start[1] - goal[1]) // +1 calming, -1 energising
  // Variety: songs from the user's last few sessions lose RECENT_PENALTY, more
  // than the pick margin, so they only come back when nothing else fits.
  // The 0.3 taste term is the genre-match term, now also earned by a chosen artist.
  const quality = (s) => direction * s.calm_score + 0.3 * tasteMatch(s, answers) - (recent.has(s.song_id) ? RECENT_PENALTY : 0)
  const playlist = orderPlaylist(candidates, start, goal, length, { quality, rand, artistOf: leadArtist, recentArtists })
  return { playlist, candidates, start, goal, catalog, covered }
}
