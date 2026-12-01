// @vitest-environment jsdom
// Smoke test of the demo-mode flow: NFR-3 disclaimer gate, FR-2 crisis screen,
// FR-3 playlist with explanations, FR-4 stage label updates.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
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
  for (const name of ['hopeless', 'cope', 'sleep']) {
    const slider = document.querySelector(`input[name="${name}"]`)
    fireEvent.change(slider, { target: { value: value ? 10 : 1 } })
  }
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
  expect(await screen.findByText(/Quick debrief/)).toBeTruthy()
  // FR-6: debrief sliders start at the intake answers (stress 5, wellbeing 1/1/1)
  for (const name of ['hopeless', 'cope', 'sleep']) {
    expect(document.querySelector(`input[name="${name}"]`).value).toBe('1')
  }
  expect(screen.getByText(/Stress level now/).querySelector('strong').textContent).toBe('5')
  fireEvent.click(screen.getByText('Skip'))
  expect(await screen.findByText(/Mood pilot/)).toBeTruthy()
})

it('FR-6: consenting tester runs a blinded session, skips the debrief, and it is counted in the pilot', async () => {
  await toQuestionnaire()
  clickGrid(78, 52)
  answerWellbeing(false)
  fireEvent.click(screen.getByLabelText(/Calm/))
  fireEvent.click(screen.getByLabelText(/mood pilot/))
  fireEvent.click(screen.getByText('Build my playlist'))
  expect(await screen.findByText(/Your Calm playlist/)).toBeTruthy()
  fireEvent.click(screen.getByText('Start guided session'))
  expect(screen.queryByTestId('stage-label')).toBeNull() // blinded: no stage cues
  fireEvent.click(screen.getByText('End session'))
  fireEvent.click(await screen.findByText('Skip'))
  expect(await screen.findByText(/Mood pilot/)).toBeTruthy()
  expect(screen.getByText(/Pilot sessions: 1\. Skipped debriefs: 1\./)).toBeTruthy()
})
