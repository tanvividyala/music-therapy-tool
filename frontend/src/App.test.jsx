// @vitest-environment jsdom
// Smoke test of the demo-mode flow: NFR-3 disclaimer gate, FR-2 crisis screen,
// FR-3 playlist with explanations, FR-4 stage label updates.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { listeningNote } from './screens/Playlist.jsx'
import App from './App.jsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function clickGrid(x, y) {
  const svg = screen.getByRole('button', { name: /Mood grid/ })
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 260, height: 260 })
  fireEvent.click(svg, { clientX: x, clientY: y })
}

async function toQuestionnaire() {
  render(<App />)
  fireEvent.click(await screen.findByText(/demo mode/))
  expect(screen.getByRole('button', { name: 'Continue' }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
}

function answerWellbeing(value) {
  const slider = document.querySelector('input[name="hopeless"]')
  fireEvent.change(slider, { target: { value: value ? 10 : 1 } })
  // FR-2: "unable to cope or keep yourself safe" is a yes/no question.
  fireEvent.click(document.querySelector(`input[name="cope"][value="${value ? 'yes' : 'no'}"]`))
}

it('FT-2: distress answers show crisis resources first, then the user can continue to the playlist', async () => {
  await toQuestionnaire()
  clickGrid(50, 30)
  answerWellbeing(true)
  fireEvent.click(screen.getByLabelText(/Calm/))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect((await screen.findByRole('alert')).textContent).toMatch(/988/)
  expect(screen.queryByText(/Your Calm playlist/)).toBeNull()
  fireEvent.click(screen.getByText('Continue to my playlist'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
})

it('FT-2: returning from the crisis screen goes back to the questionnaire', async () => {
  await toQuestionnaire()
  clickGrid(50, 30)
  answerWellbeing(true)
  fireEvent.click(screen.getByLabelText(/Calm/))
  fireEvent.click(screen.getByText('Build my playlist'))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByText('Return to questionnaire'))
  expect(await screen.findByText('Build my playlist')).toBeTruthy()
  expect(screen.queryByText(/Your Calm playlist/)).toBeNull()
})

it('FT-1: questionnaire to playlist, session stage changes, end returns to playlist', async () => {
  await toQuestionnaire()
  clickGrid(78, 52) // about (-0.4, +0.6)
  answerWellbeing(false)
  expect(await screen.findByText(/Suggestion:/)).toBeTruthy()
  fireEvent.click(screen.getByLabelText(/Calm/))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
  const items = document.querySelectorAll('ol li')
  expect(items.length).toBeGreaterThan(3)
  fireEvent.click(screen.getByText('Start guided session'))
  const first = screen.getByTestId('stage-label').textContent
  const firstComment = screen.getByTestId('commentary').textContent
  expect(first).toMatch(/MATCH/)
  for (let i = 0; i < items.length - 1; i++) fireEvent.click(screen.getByText('Next'))
  expect(screen.getByTestId('stage-label').textContent).toMatch(/SETTLE/)
  expect(screen.getByTestId('commentary').textContent).not.toBe(firstComment)
  fireEvent.click(screen.getByText('End session'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
})

it('FR-3: "How was this calculated?" explains the moods and returns to the playlist', async () => {
  await toQuestionnaire()
  clickGrid(78, 52)
  answerWellbeing(false)
  fireEvent.click(await screen.findByLabelText(/Calm/))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
  fireEvent.click(screen.getByText('How was this calculated?'))
  expect(await screen.findByRole('heading', { name: 'How was this calculated?' })).toBeTruthy()
  // Plain words for everyone, and the exact methods underneath.
  expect(screen.getByText(/Ridge regression/)).toBeTruthy()
  expect(screen.getAllByText(/Claude API/).length).toBeGreaterThan(0)
  expect(screen.getByText(/You started at/)).toBeTruthy()
  fireEvent.click(screen.getAllByText('Back to playlist')[0])
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
})

it('SHELVED FR-6: the mood pilot is not offered in the app', async () => {
  await toQuestionnaire()
  expect(screen.queryByText(/Pilot study/)).toBeNull()
  expect(screen.queryByText('Pilot results')).toBeNull()
})

it('FR-2: the safety question is yes/no, must be answered, and Yes alone shows crisis resources', async () => {
  await toQuestionnaire()
  clickGrid(78, 52)
  fireEvent.click(screen.getByLabelText(/Calm/))
  expect(screen.getByText('Build my playlist').disabled).toBe(true)
  expect(screen.getByText(/Still needed: the safety question/)).toBeTruthy()
  // Everything else calm (stress 5, other item at its default): Yes alone triggers the crisis screen.
  fireEvent.click(screen.getByRole('radio', { name: 'Yes' }))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect((await screen.findByRole('alert')).textContent).toMatch(/988/)
})

it('History: a past session can be reopened, played again and deleted', async () => {
  await toQuestionnaire()
  clickGrid(78, 52)
  answerWellbeing(false)
  fireEvent.click(screen.getByLabelText(/Calm/))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
  const titles = [...document.querySelectorAll('.track-title strong')].map((e) => e.textContent)

  fireEvent.click(screen.getByText('History'))
  expect(await screen.findByText('Your past sessions')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /^Open Calm session/ }))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
  expect([...document.querySelectorAll('.track-title strong')].map((e) => e.textContent)).toEqual(titles)
  fireEvent.click(screen.getByText('Start guided session'))
  expect(screen.getByTestId('stage-label').textContent).toMatch(/MATCH/)
  fireEvent.click(screen.getByText('End session'))
  fireEvent.click(await screen.findByText('Back to history'))

  window.confirm = () => true
  fireEvent.click(await screen.findByRole('button', { name: /^Delete Calm session/ }))
  expect(await screen.findByText('No sessions yet.')).toBeTruthy()
})

describe('listeningNote (spec section 5: report the usable count)', () => {
  it('reports what was read and why tracks were dropped', () => {
    const note = listeningNote({
      library: { read: 1000, total: 2400, denied: false }, considered: { top: 120, saved: 900 },
      capped: 30, noFeatures: { saved: 140 }, badBpm: 5, noMood: 0, kept: { top: 100, saved: 745 },
    })
    expect(note).toContain('1,000 most recent Liked Songs (of 2,400)')
    expect(note).toContain('Looked at 1,020 tracks')
    expect(note).toContain('140 had no audio features on ReccoBeats')
    expect(note).toContain('5 had no usable BPM')
    expect(note).not.toContain('mood-scored')
  })
  it('asks for a fresh login when the library scope is missing', () => {
    expect(listeningNote({ library: { denied: true }, considered: {} })).toContain('Log out and back in')
    expect(listeningNote(null)).toBe('')
  })
})
