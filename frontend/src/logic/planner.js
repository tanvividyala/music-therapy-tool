// Mirrors src/tmr/planner.py. Part of FR-3 (iso-principle ordering).
import { LENGTH_TOLERANCE_MIN } from '../config.js'

export const distance = (song, point) => Math.hypot(song.valence - point[0], song.arousal - point[1])

/**
 * The route as a list of points: start, any waypoints, goal. Distance to the
 * goal must fall all along the route, or the iso order (UT-3) can't follow it.
 * That holds exactly when each waypoint lies inside the circle whose diameter
 * runs from the point before it to the goal, so a waypoint outside is pulled
 * in toward that circle's center until it fits. Release's peak is kept for
 * every start mood this way, just lower when the start leaves less room.
 */
export function routePath(start, goal, via = []) {
  const pts = [start]
  for (const p of via || []) {
    const prev = pts[pts.length - 1]
    const c = [(prev[0] + goal[0]) / 2, (prev[1] + goal[1]) / 2]
    const r = 0.95 * Math.hypot(prev[0] - goal[0], prev[1] - goal[1]) / 2
    const off = Math.hypot(p[0] - c[0], p[1] - c[1])
    if (r < 0.05) continue // start is next to the goal: no room for a detour
    pts.push(off <= r ? p : [c[0] + ((p[0] - c[0]) * r) / off, c[1] + ((p[1] - c[1]) * r) / off])
  }
  return [...pts, goal]
}

/** Distance from a song to the nearest point of a route (list of points). */
export function distToPath(song, path) {
  let best = Infinity
  for (let i = 0; i < path.length - 1; i++) {
    const [a, b] = [path[i], path[i + 1]]
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
    const len2 = dx * dx + dy * dy || 1
    const t = Math.max(0, Math.min(1, ((song.valence - a[0]) * dx + (song.arousal - a[1]) * dy) / len2))
    best = Math.min(best, Math.hypot(song.valence - (a[0] + t * dx), song.arousal - (a[1] + t * dy)))
  }
  return best
}

/**
 * The point on a route that is distance d from the goal. Picks are ordered by
 * distance to the goal, so a pick at d aims for this point: on a route with a
 * waypoint (Release's peak) the middle of the playlist bends through it.
 */
export function pointAtGoalDistance(path, goal, d) {
  const toGoal = (p) => Math.hypot(p[0] - goal[0], p[1] - goal[1])
  if (d >= toGoal(path[0])) return path[0]
  for (let i = 0; i < path.length - 1; i++) {
    const [a, b] = [path[i], path[i + 1]]
    if (d > toGoal(b)) {
      const at = (t) => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]
      let lo = 0
      let hi = 1
      for (let k = 0; k < 30; k++) {
        const mid = (lo + hi) / 2
        if (toGoal(at(mid)) > d) lo = mid
        else hi = mid
      }
      return at((lo + hi) / 2)
    }
  }
  return goal
}

/** FR-4 session stage for a position: match, shift or settle. */
export function stage(index, total) {
  const third = total / 3
  if (index < third) return 'match'
  if (index < 2 * third) return 'shift'
  return 'settle'
}

// Within this distance on the mood grid a song counts as close to a point in
// its explanation. Roughly the model's typical error (held-out MAE 0.2-0.3).
const CLOSE = 0.25

function tempoWord(bpm) {
  if (bpm < 75) return 'slow'
  if (bpm < 110) return 'mid-tempo'
  return 'fast'
}

/**
 * The audible reasons behind a song's mood point, strongest first. Uses the
 * same inputs as the mood model: ReccoBeats energy, acousticness, loudness,
 * key mode and valence when we have them (the user's Spotify songs), otherwise
 * the song's mood estimate (catalog songs).
 */
export function traits(song) {
  const f = song.features
  const out = []
  if (f) {
    if (f.energy != null && f.energy < 0.35) out.push('low-energy')
    else if (f.energy != null && f.energy > 0.7) out.push('high-energy')
    if (f.acousticness != null && f.acousticness > 0.6) out.push('acoustic')
    if (f.loudness != null && f.loudness < -14) out.push('quiet')
    else if (f.loudness != null && f.loudness > -6) out.push('loud')
    if (f.valence != null && f.valence < 0.3) out.push('dark-sounding')
    else if (f.valence != null && f.valence > 0.7) out.push('bright-sounding')
    if (f.mode != null) out.push(Number(f.mode) === 1 ? 'major-key' : 'minor-key')
  } else {
    if (song.arousal < -0.3) out.push('low-energy')
    else if (song.arousal > 0.3) out.push('high-energy')
    if (song.valence < -0.3) out.push('dark-sounding')
    else if (song.valence > 0.3) out.push('bright-sounding')
  }
  return out.slice(0, 3)
}

// Lyric mood from Claude's reading when we have it (it understands irony and
// storytelling), else the emotion classifier. Kept to a few words: the song's
// mood tags, shown above the explanation, say the rest.
function lyricPhrase(song) {
  const v = song.llm_valence ?? song.lyric_valence
  if (v == null) return ''
  const tone = v < -0.3 ? 'sad' : v > 0.3 ? 'hopeful' : 'neutral'
  return ` with ${tone} lyrics`
}

// Why a song from the user's own listening was picked (frontend only; the
// Python planner has no listening history yet).
function sourcePhrase(song) {
  if (song.gapFill) return ' by an artist you listen to, though not in your listening (none of your songs reached this mood)'
  if (song.source === 'top') return ' from your top tracks'
  if (song.source === 'saved') return ' from your Liked Songs'
  if (song.source === 'artist' && song.picked) return ' by an artist you chose'
  if (song.source === 'artist') return ' by one of your top artists'
  if (song.source === 'similar' && song.similarTo) return ` by an artist similar to ${song.similarTo}`
  if (song.source === 'similar') return ' by an artist similar to ones you chose'
  if (song.source === 'genre' && song.genre) return ` from ${song.genre}, a genre you listen to`
  return ''
}

/**
 * One-sentence explanation per track (FR-3), naming what actually places the
 * song: tempo, the audio traits behind its mood, its lyric tone and where it
 * came
 * from, then what it does at this stage of the session.
 */
export function explain(song, stageName, start, goal) {
  const instrumental = song.instrumental ?? song.lyric_valence == null
  const desc = [`${tempoWord(song.bpm)} (${Math.round(song.bpm)} BPM)`, ...traits(song)].join(', ')
  const what = `A ${desc} ${instrumental ? 'instrumental' : 'song'}${instrumental ? '' : lyricPhrase(song)}${sourcePhrase(song)}${song.nudged ? ' (placed using your feedback on it)' : ''}`
  // Song moods are estimates (see "How was this calculated?"), so closeness is
  // said in words, not as a distance with false precision.
  if (stageName === 'match') {
    const near = distance(song, start) <= CLOSE
    return `${what} that ${near ? 'sits close to' : 'is the closest available match to'} how you feel right now, so it meets you where you are.`
  }
  if (stageName === 'shift') {
    return `${what} that moves you a step further toward your goal.`
  }
  const near = distance(song, goal) <= CLOSE
  return `${what} that is ${near ? 'close to your goal mood' : 'as close to your goal mood as the available songs get'}, helping you settle there.`
}

/**
 * UT-3: pick and order songs so the playlist moves from start toward goal.
 * candidates: [{ valence, arousal, duration_min, ... }]. Returns a NEW list;
 * the candidate pool is not modified. Same method as planner.py:
 *   1. sort by distance to goal, farthest first (distance never increases)
 *   2. pick evenly spaced songs until total time is close to length
 *   3. trim/add songs so the total is within +/- tolerance (NFR-5)
 */
// Variety (rand given): a middle pick is drawn from the songs in its slice that
// score within PICK_MARGIN of the best, and each end from the songs within
// END_SLACK of the closest one to that end, so repeat sessions differ.
const PICK_MARGIN = 0.3
const END_SLACK = 0.1
// How strongly a middle pick is pulled toward its point on the start -> goal line.
const PATH_WEIGHT = 1

const randomOf = (list, rand) => list[Math.min(list.length - 1, Math.floor(rand() * list.length))]

// Variety between near-equal songs (rand given): among the songs a slot may
// draw from, prefer the artist used least in this playlist so far, then one
// not heard in recent sessions. Only the random tie-break changes; which songs
// count as near-equal (PICK_MARGIN, END_SLACK) and the iso order do not.
function freshest(list, artistOf, used, recentArtists) {
  const uses = (s) => used.get(artistOf(s)) || 0
  const least = Math.min(...list.map(uses))
  const rare = list.filter((s) => uses(s) === least)
  const notRecent = rare.filter((s) => !recentArtists.has(artistOf(s)))
  return notRecent.length ? notRecent : rare
}

const defaultArtistOf = (s) => String(s.artist || '').toLowerCase()

export function orderPlaylist(candidates, start, goal, length, { quality = null, rand = null, artistOf = defaultArtistOf, recentArtists = new Set(), via = [] } = {}) {
  const sorted = [...candidates].sort((a, b) => distance(b, goal) - distance(a, goal))
  if (sorted.length === 0) return []

  // The opener is the song nearest the start mood anywhere in the pool (UT-3),
  // not just the one farthest from the goal, so the playlist really begins
  // where the user is. Songs farther from the goal than the opener can't come
  // after it without breaking the iso order, so they are dropped.
  // Only songs that leave enough music after them to fill the session can open.
  const used = new Map() // artist -> times already in this playlist (variety, rand only)
  const after = sorted.map((s) => s.duration_min)
  for (let j = after.length - 2; j >= 0; j--) after[j] += after[j + 1]
  const can = sorted.map((s, j) => j).filter((j) => j === 0 || after[j] >= length - LENGTH_TOLERANCE_MIN)
  const near = Math.min(...can.map((j) => distance(sorted[j], start)))
  let opener = can.find((j) => distance(sorted[j], start) === near)
  if (rand) {
    const score = (s) => (quality ? quality(s) : 0)
    const ties = can.filter((j) => distance(sorted[j], start) <= near + END_SLACK)
    const best = Math.max(...ties.map((j) => score(sorted[j])))
    const keep = ties.filter((j) => score(sorted[j]) >= best - PICK_MARGIN)
    opener = randomOf(freshest(keep, (j) => artistOf(sorted[j]), used, recentArtists), rand)
    const a = artistOf(sorted[opener])
    if (a) used.set(a, 1)
  }
  const pool = sorted.slice(opener)
  const n = pool.length

  const tol = LENGTH_TOLERANCE_MIN
  const avg = pool.reduce((s, x) => s + x.duration_min, 0) / n
  const k = Math.min(Math.max(2, Math.round(length / avg)), n)

  let chosen
  if (k === 1) chosen = [0]
  else chosen = [...new Set(Array.from({ length: k }, (_, i) => Math.round((i * (n - 1)) / (k - 1))))].sort((a, b) => a - b)

  // FR-3 scoring: with a quality score (calm score and genre match, see api.js),
  // each middle pick takes the best song from its own slice of the path instead
  // of the exact evenly spaced one. The ends stay fixed (UT-3: first closest to
  // the start, last closest to the goal) and slices never overlap, so distance
  // to the goal still never increases.
  const bounds = chosen.map((c, i) => (i === 0 ? 0 : Math.ceil((chosen[i - 1] + c) / 2)))
  const last = chosen.length - 1

  // Variety at the ends: any song in the first (last) slice that is nearly as
  // close to the start (goal) as the closest one can open (close) the session.
  // Slices don't overlap, so distance to the goal still never increases.
  const artistAt = (j) => artistOf(pool[j])
  const drawFresh = (ties) => {
    const j = randomOf(freshest(ties, artistAt, used, recentArtists), rand)
    if (artistAt(j)) used.set(artistAt(j), (used.get(artistAt(j)) || 0) + 1)
    return j
  }

  if (rand && chosen.length >= 2) {
    const score = (j) => (quality ? quality(pool[j]) : 0)
    // The opener is already drawn (index 0); draw the closer from the last slice.
    const slice = Array.from({ length: n - bounds[last] }, (_, k) => bounds[last] + k).filter((j) => j > 0)
    if (slice.length) {
      const near = Math.min(...slice.map((j) => distance(pool[j], goal)))
      const ties = slice.filter((j) => distance(pool[j], goal) <= near + END_SLACK)
      const best = Math.max(...ties.map(score))
      chosen[last] = drawFresh(ties.filter((j) => score(j) >= best - PICK_MARGIN))
    }
  }

  // Each middle pick also favours songs near its own point on the route, so the
  // path moves steadily instead of zigzagging sideways across the grid. A
  // straight route uses the point i/last of the way along. A route with a
  // waypoint (Release: energy climbs to a peak, then settles) uses the point
  // on the route as far from the goal as this slot's evenly spaced song, so
  // the bend lands where the iso order puts songs of that distance.
  const path = routePath(start, goal, via)
  if (chosen.length > 2) {
    chosen = chosen.map((c, i) => {
      if (i === 0 || i === last) return c
      const lo = Math.max(bounds[i], chosen[0] + 1)
      const hi = Math.min(i + 1 < chosen.length ? bounds[i + 1] - 1 : n - 2, chosen[last] - 1)
      const t = i / last
      const ideal = path.length > 2
        ? pointAtGoalDistance(path, goal, distance(pool[c], goal))
        : [start[0] + t * (goal[0] - start[0]), start[1] + t * (goal[1] - start[1])]
      const score = (j) => (quality ? quality(pool[j]) : 0) - PATH_WEIGHT * distance(pool[j], ideal)
      const slice = Array.from({ length: Math.max(0, hi - lo + 1) }, (_, k) => lo + k)
      if (!slice.length) return c
      const best = Math.max(...slice.map(score))
      // rand: draw from the near-best songs in this slice instead of always the top one.
      if (rand) return drawFresh(slice.filter((j) => score(j) >= best - PICK_MARGIN))
      return slice.find((j) => score(j) === best)
    })
  }

  const total = (idx) => idx.reduce((s, i) => s + pool[i].duration_min, 0)

  // Too long: drop the middle-most song (keeps both ends of the path).
  while (total(chosen) > length + tol && chosen.length > 2) chosen.splice(Math.floor(chosen.length / 2), 1)

  // Too short: add the first unused song that still fits.
  if (total(chosen) < length - tol) {
    for (let i = 0; i < n; i++) {
      if (chosen.includes(i)) continue
      if (total(chosen) + pool[i].duration_min <= length + tol) {
        chosen.push(i)
        chosen.sort((a, b) => a - b)
      }
      if (total(chosen) >= length - tol) break
    }
  }

  const picked = chosen.map((i) => pool[i])
  return picked.map((song, idx) => {
    const s = stage(idx, picked.length)
    return { ...song, stage: s, explanation: explain(song, s, start, goal) }
  })
}

/** SHELVED (FR-6): pilot "shuffled" condition: same tracks, random order. Unused by the app for now. */
export function shuffled(playlist, rand = Math.random) {
  const out = [...playlist]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out.map((song, idx) => ({ ...song, stage: stage(idx, out.length) }))
}
