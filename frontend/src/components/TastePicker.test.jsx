// @vitest-environment jsdom
// Questionnaire step 6: the genre and artist picker.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import TastePicker from './TastePicker.jsx'

afterEach(cleanup)

function Harness(props) {
  const [genres, setGenres] = useState(props.genres || [])
  const [artists, setArtists] = useState(props.artists || [])
  const [similar, setSimilar] = useState(true)
  return (
    <>
      <TastePicker {...props} genres={genres} onGenres={setGenres} artists={artists} onArtists={setArtists} similar={similar} onSimilar={setSimilar} />
      <output data-testid="state">{JSON.stringify({ genres, artists: artists.map((a) => a.name), similar })}</output>
    </>
  )
}
const state = () => JSON.parse(screen.getByTestId('state').textContent)

async function type(label, text) {
  vi.useFakeTimers()
  const box = screen.getByRole('combobox', { name: label })
  fireEvent.focus(box)
  fireEvent.change(box, { target: { value: text } })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400)
  })
  vi.useRealTimers()
  return box
}

it('adds genres from autocomplete, free text and suggestions, and removes them', async () => {
  render(<Harness vocab={['indie folk', 'indie rock', 'jazz']} topGenres={['shoegaze']} />)
  const box = await type('Add a genre', 'indie')
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['indie folk', 'indie rock'])
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(state().genres).toEqual(['indie rock'])

  await type('Add a genre', 'Bedroom Pop')
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Add a genre' }), { key: 'Escape' })
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Add a genre' }), { key: 'Enter' })
  expect(state().genres).toEqual(['indie rock', 'bedroom pop'])

  fireEvent.click(screen.getByRole('button', { name: 'Add shoegaze' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove indie rock' }))
  expect(state().genres).toEqual(['bedroom pop', 'shoegaze'])
})

it('searches Spotify for artists and suggests similar ones', async () => {
  const bonIver = { id: 'b', name: 'Bon Iver', genres: ['indie folk'] }
  const searchArtists = vi.fn(async () => [bonIver])
  const similarArtists = vi.fn(async () => [{ id: 's', name: 'Sufjan Stevens', genres: [] }])
  render(<Harness searchArtists={searchArtists} similarArtists={similarArtists} topArtists={[{ id: 't', name: 'Top One' }]} />)

  const box = await type('Search for an artist', 'bon')
  expect(searchArtists).toHaveBeenCalledWith('bon')
  fireEvent.mouseDown(screen.getByRole('option', { name: /Bon Iver/ }))
  expect(state().artists).toEqual(['Bon Iver'])
  expect(box.value).toBe('')

  fireEvent.click(await screen.findByRole('button', { name: 'Add Sufjan Stevens' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add Top One' }))
  expect(state().artists).toEqual(['Bon Iver', 'Sufjan Stevens', 'Top One'])
  expect(similarArtists).toHaveBeenCalledWith(bonIver)

  fireEvent.click(screen.getByRole('checkbox'))
  expect(state().similar).toBe(false)
})

it('searches catalog artists without Spotify (demo mode)', async () => {
  render(<Harness localArtists={['Coldplay', 'Bob Dylan']} />)
  await type('Search for an artist', 'cold')
  fireEvent.mouseDown(screen.getByRole('option', { name: 'Coldplay' }))
  expect(state().artists).toEqual(['Coldplay'])
  expect(screen.queryByRole('checkbox')).toBeNull() // no similar-artist search without Spotify
})
