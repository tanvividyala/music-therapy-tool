// Questionnaire step 6: genres and artists. Chosen items are removable chips;
// a search box adds more (Spotify artist search when signed in, the catalog
// otherwise), and suggestion chips offer the user's Spotify genres and top
// artists plus artists similar to the ones they picked.
import { useEffect, useId, useRef, useState } from 'react'

export const MAX_GENRES = 8
export const MAX_ARTISTS = 10

const same = (a, b) => (a.id && b.id ? a.id === b.id : a.name.toLowerCase() === b.name.toLowerCase())

/** A removable chosen item. */
function Picked({ label, image, onRemove }) {
  return (
    <span className="picked">
      {image && <img src={image} alt="" className="picked-img" />}
      <span>{label}</span>
      <button type="button" className="picked-x" onClick={onRemove} aria-label={`Remove ${label}`}>×</button>
    </span>
  )
}

/** A one-click suggestion. */
function Suggest({ label, onAdd, disabled }) {
  return (
    <button type="button" className="suggest" onClick={onAdd} disabled={disabled} aria-label={`Add ${label}`}>
      <span aria-hidden="true">+</span> {label}
    </button>
  )
}

/**
 * Search box with a listbox of results. search(q) -> Promise<items> or items.
 * Enter picks the highlighted result (or, with allowFree, the typed text);
 * it never submits the questionnaire.
 */
function Combo({ label, placeholder, search, render, onPick, allowFree = false, disabled }) {
  const [q, setQ] = useState('')
  const [items, setItems] = useState([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const listId = useId()
  const seq = useRef(0)
  const searchRef = useRef(search)
  useEffect(() => {
    searchRef.current = search
  }, [search])

  useEffect(() => {
    const query = q.trim()
    if (!query) {
      setItems([])
      return undefined
    }
    const n = ++seq.current
    const t = setTimeout(async () => {
      const found = await Promise.resolve(searchRef.current(query)).catch(() => [])
      if (n === seq.current) {
        setItems(found)
        setActive(0)
      }
    }, 350) // wait for a typing pause: fewer search requests
    return () => clearTimeout(t)
  }, [q])

  function pick(item) {
    onPick(item)
    setQ('')
    setItems([])
    setOpen(false)
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setActive((a) => Math.min(a + 1, items.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === 'Enter' || (allowFree && e.key === ',')) {
      e.preventDefault()
      if (open && items[active]) pick(items[active])
      else if (allowFree && q.trim()) pick(q.trim().replace(/,$/, ''))
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  const showList = open && items.length > 0
  return (
    <div className="combo">
      <input
        className="input"
        role="combobox"
        aria-label={label}
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList ? `${listId}-${active}` : undefined}
        autoComplete="off"
        value={q}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => {
          setQ(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={onKeyDown}
      />
      {showList && (
        <ul className="combo-list" role="listbox" id={listId}>
          {items.map((it, i) => (
            <li
              key={i}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'is-active' : ''}
              onMouseDown={(e) => {
                e.preventDefault() // keep focus; pick before blur closes the list
                pick(it)
              }}
              onMouseEnter={() => setActive(i)}
            >
              {render(it)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * genres: string[]; artists: { id?, name, image?, genres? }[]; similar: boolean.
 * vocab: genre names to autocomplete from. topArtists / topGenres: from Spotify.
 * searchArtists(q) / similarArtists(artist): Spotify lookups, or null (demo mode,
 * where artist search falls back to localArtists).
 */
export default function TastePicker({
  genres, onGenres, artists, onArtists, similar, onSimilar,
  vocab = [], topGenres = [], topArtists = [], localArtists = [],
  searchArtists = null, similarArtists = null,
}) {
  const [alike, setAlike] = useState({}) // artist id -> similar artists

  // Similar-artist suggestions for the most recently picked artists.
  const seeds = artists.filter((a) => a.id).slice(-3)
  const seedKey = seeds.map((a) => a.id).join(',')
  useEffect(() => {
    if (!similarArtists) return
    for (const a of seeds) {
      if (alike[a.id]) continue
      similarArtists(a).then((xs) => setAlike((m) => ({ ...m, [a.id]: xs }))).catch(() => {})
    }
    // seeds is derived from seedKey; alike is read only to skip repeats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey, similarArtists])

  const hasGenre = (g) => genres.some((x) => x.toLowerCase() === g.toLowerCase())
  const addGenre = (g) => {
    const v = String(g).trim().toLowerCase()
    if (v && !hasGenre(v) && genres.length < MAX_GENRES) onGenres([...genres, v])
  }
  const hasArtist = (a) => artists.some((x) => same(x, a))
  const addArtist = (a) => {
    if (!hasArtist(a) && artists.length < MAX_ARTISTS) onArtists([...artists, a])
  }

  const genreSearch = (q) => {
    const s = q.toLowerCase()
    const pool = [...new Set([...topGenres, ...vocab].map((g) => g.toLowerCase()))].filter((g) => !hasGenre(g))
    return pool.filter((g) => g.startsWith(s)).concat(pool.filter((g) => !g.startsWith(s) && g.includes(s))).slice(0, 8)
  }
  const artistSearch = searchArtists
    // Two letters before asking Spotify: every keystroke pause is a request.
    ? (q) => (q.length < 2 ? [] : searchArtists(q).then((xs) => xs.filter((a) => !hasArtist(a))))
    : (q) => localArtists.filter((n) => n.toLowerCase().includes(q.toLowerCase())).slice(0, 8).map((name) => ({ name }))

  const genreIdeas = topGenres.filter((g) => !hasGenre(g)).slice(0, 8)
  const artistIdeas = topArtists.filter((a) => !hasArtist(a)).slice(0, 8)
  const fullG = genres.length >= MAX_GENRES
  const fullA = artists.length >= MAX_ARTISTS

  return (
    <div className="taste">
      <div className="taste-part">
        <span className="choice-title">Genres {genres.length > 0 && <span className="num">({genres.length}/{MAX_GENRES})</span>}</span>
        {genres.length > 0 && (
          <div className="chips">
            {genres.map((g) => <Picked key={g} label={g} onRemove={() => onGenres(genres.filter((x) => x !== g))} />)}
          </div>
        )}
        <Combo
          label="Add a genre"
          placeholder={fullG ? 'Genre limit reached' : 'Add a genre, e.g. indie folk'}
          search={genreSearch}
          render={(g) => g}
          onPick={addGenre}
          allowFree
          disabled={fullG}
        />
        {genreIdeas.length > 0 && (
          <div className="suggest-row">
            <span className="muted">From your Spotify:</span>
            {genreIdeas.map((g) => <Suggest key={g} label={g} onAdd={() => addGenre(g)} disabled={fullG} />)}
          </div>
        )}
      </div>

      <div className="taste-part">
        <span className="choice-title">Artists {artists.length > 0 && <span className="num">({artists.length}/{MAX_ARTISTS})</span>}</span>
        {artists.length > 0 && (
          <div className="chips">
            {artists.map((a) => <Picked key={a.id || a.name} label={a.name} image={a.image} onRemove={() => onArtists(artists.filter((x) => !same(x, a)))} />)}
          </div>
        )}
        <Combo
          label="Search for an artist"
          placeholder={fullA ? 'Artist limit reached' : 'Search for an artist'}
          search={artistSearch}
          render={(a) => (
            <span className="combo-artist">
              {a.image ? <img src={a.image} alt="" className="picked-img" /> : <span className="picked-img" aria-hidden="true" />}
              <span>{a.name}</span>
              {a.genres?.length > 0 && <span className="muted">{a.genres.slice(0, 2).join(', ')}</span>}
            </span>
          )}
          onPick={addArtist}
          disabled={fullA}
        />
        {artistIdeas.length > 0 && (
          <div className="suggest-row">
            <span className="muted">Your top artists:</span>
            {artistIdeas.map((a) => <Suggest key={a.id || a.name} label={a.name} onAdd={() => addArtist(a)} disabled={fullA} />)}
          </div>
        )}
        {seeds.map((s) => {
          const ideas = (alike[s.id] || []).filter((a) => !hasArtist(a)).slice(0, 6)
          return ideas.length > 0 && (
            <div className="suggest-row" key={s.id}>
              <span className="muted">Like {s.name}:</span>
              {ideas.map((a) => <Suggest key={a.id} label={a.name} onAdd={() => addArtist(a)} disabled={fullA} />)}
            </div>
          )
        })}
        {similarArtists && (
          <label className="check">
            <input type="checkbox" checked={similar} onChange={(e) => onSimilar(e.target.checked)} disabled={!artists.length} />
            <span>Also find music by artists similar to the ones I picked</span>
          </label>
        )}
      </div>
    </div>
  )
}
