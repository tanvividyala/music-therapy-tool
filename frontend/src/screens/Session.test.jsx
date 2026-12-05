// @vitest-environment jsdom
// FR-4 guided session: the left / right arrow keys switch tracks.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import Session from './Session.jsx'

afterEach(cleanup)

const song = (n, stage) => ({ song_id: n, title: `Song ${n}`, artist: `Artist ${n}`, stage, valence: 0, arousal: 0, duration_min: 3, explanation: `Why ${n}` })
const result = { playlist: [song(1, 'match'), song(2, 'shift'), song(3, 'settle')], start: [-0.4, 0.6], goal: [0.4, -0.4] }
const at = () => screen.getByText(/Track \d of 3/).textContent

describe('Session: arrow keys switch tracks', () => {
  it('right goes to the next track, left to the previous, and both stop at the ends', () => {
    render(<Session result={result} onEnd={() => {}} />)
    expect(at()).toBe('Track 1 of 3')
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(at()).toBe('Track 1 of 3')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(at()).toBe('Track 2 of 3')
    expect(screen.getByTestId('stage-label').textContent).toMatch(/SHIFT/)
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(at()).toBe('Track 3 of 3')
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(at()).toBe('Track 2 of 3')
  })

  it('ignores arrows with a modifier held or while typing in a field', () => {
    render(<><input aria-label="note" /><Session result={result} onEnd={() => {}} /></>)
    fireEvent.keyDown(window, { key: 'ArrowRight', metaKey: true })
    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true })
    expect(at()).toBe('Track 1 of 3')
    fireEvent.keyDown(screen.getByLabelText('note'), { key: 'ArrowRight' })
    expect(at()).toBe('Track 1 of 3')
  })

  it('no longer shows the "Not what you expected?" feedback row', () => {
    render(<Session result={result} onEnd={() => {}} />)
    expect(screen.queryByText(/Not what you expected/)).toBeNull()
    expect(screen.queryByRole('button', { name: /felt calmer/i })).toBeNull()
  })
})
