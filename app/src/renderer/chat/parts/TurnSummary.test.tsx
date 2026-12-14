import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TurnSummary } from './TurnSummary'
import { errorCount, formatCost, formatTokens, formatTurnDuration, stepCount } from '../turnFormat'

const step = (id: string) => ({ id, name: 'read_file' })

describe('turn formatting', () => {
  it('seconds, minutes+seconds', () => {
    expect(formatTurnDuration(42_000)).toBe('42s')
    expect(formatTurnDuration(61_000)).toBe('1m 01s')
  })
  it('tokens and cost', () => {
    expect(formatTokens(12_400)).toBe('12.4k tokens')
    expect(formatTokens(850)).toBe('850 tokens')
    expect(formatCost(0.083)).toBe('$0.08')
  })
})

describe('TurnSummary pill', () => {
  afterEach(() => vi.useRealTimers())
  const txt = () => screen.getByRole('status').textContent

  it('finished turn: step count and duration; tokens/cost only in the footer', () => {
    render(<TurnSummary running={false} startedAt={1000} turn={{ endedAt: 62_000, tokens: 12_400, costUsd: 0.08 }} steps={[step('a'), step('b'), step('c')]} />)
    expect(txt()).toBe('3 steps·1m 01s')
    expect(txt()).not.toMatch(/token|\$/)
    fireEvent.click(screen.getByRole('button', { name: /3 step/ }))
    expect(screen.getByText('Total 1m 01s · 12.4k tokens · $0.08')).toBeTruthy()
  })
  it('loaded history: only the step count, footer has nothing', () => {
    render(<TurnSummary running={false} startedAt={1000} steps={[step('a'), step('b')]} />)
    expect(txt()).toBe('2 steps')
    fireEvent.click(screen.getByRole('button'))
    expect(screen.queryByText(/Total/)).toBeNull()
  })
  it('errors add a red segment', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={[step('a'), { id: 'b', name: 'terminal', isError: true }]} />)
    expect(txt()).toBe('2 steps·5s·1 error')
  })
  it('an interrupted turn without an end time never shows Working', () => {
    render(<TurnSummary running={false} startedAt={1000} steps={[step('a')]} />)
    expect(txt()).not.toMatch(/Working/)
  })
  it('a turn with no steps shows only the duration, not a button', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 3000 }} steps={[]} />)
    expect(txt()).toBe('3s')
    expect(screen.queryByRole('button')).toBeNull()
  })
  it('nothing to show renders nothing', () => {
    const { container } = render(<TurnSummary running={false} steps={[]} />)
    expect(container.firstChild).toBeNull()
  })
  it('running: live counter ticks and the current step is named', () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    render(<TurnSummary running startedAt={58_000} steps={[{ id: 'a', name: 'terminal' }, step('b')]} />)
    expect(txt()).toBe('Working · 0:42·Reading a file…')
    act(() => void vi.advanceTimersByTime(3000))
    expect(txt()).toContain('Working · 0:45')
  })
  it('aria-expanded follows the toggle', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={[step('a')]} />)
    const b = screen.getByRole('button')
    expect(b.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(b)
    expect(b.getAttribute('aria-expanded')).toBe('true')
  })
  it('a reloaded turn of thinking only is an openable "Thinking" pill', () => {
    render(<TurnSummary running={false} steps={[]} details><p>a thought</p></TurnSummary>)
    fireEvent.click(screen.getByRole('button', { name: 'Thinking' }))
    expect(screen.getByText('a thought')).toBeTruthy()
  })
  it('the card opens above the pill and keeps the totals under the details', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={[step('a')]} details><p>detail</p></TurnSummary>)
    const pill = screen.getByRole('button')
    fireEvent.click(pill)
    const detail = screen.getByText('detail')
    expect(detail.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText('Total 5s')).toBeTruthy()
  })
  it('formats', () => {
    expect(stepCount(11)).toBe('11 steps')
    expect(errorCount(1)).toBe('1 error')
  })
})

describe('TurnSummary timeline', () => {
  const steps = [
    { id: 'a', name: 'read_file', summary: '/tmp/a.md', durationS: 1.2, args: { path: '/tmp/a.md' }, result: 'x'.repeat(2500) },
    { id: 'b', name: 'terminal', args: { command: 'ls' }, result: 'ok' }
  ]
  const pill = () => screen.getByRole('button', { name: /2 step/ })
  it('opens and closes the timeline with friendly labels', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={steps} />)
    expect(screen.queryByText('Running a command')).toBeNull()
    fireEvent.click(pill())
    expect(screen.getByText('Reading a file')).toBeTruthy()
    expect(screen.getByText('/tmp/a.md')).toBeTruthy()
    expect(screen.getByText('1.2 s')).toBeTruthy()
    expect(screen.getByText('ls')).toBeTruthy()
    fireEvent.click(pill())
    expect(screen.queryByText('Running a command')).toBeNull()
  })
  it('a row shows params and result; long output is cut until Full output', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={steps} />)
    fireEvent.click(pill())
    expect(screen.queryByText(/"path"/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Reading a file/ }))
    expect(screen.getByText(/"path"/)).toBeTruthy()
    expect(screen.getByText('x'.repeat(2000))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Full output' }))
    expect(screen.getByText('x'.repeat(2500))).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Full output' })).toBeNull()
  })
  it('consecutive identical kinds collapse and expand to their items', () => {
    const many = [1, 2, 3, 4].map((i) => ({ id: `r${i}`, name: 'read_file', args: { path: `/f${i}.md` } }))
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={many} />)
    fireEvent.click(screen.getByRole('button', { name: /4 step/ }))
    expect(screen.getByText('Reading a file ×4')).toBeTruthy()
    expect(screen.queryByText('/f1.md')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Reading a file ×4/ }))
    expect(screen.getByText('/f1.md')).toBeTruthy()
    expect(screen.getByText('/f4.md')).toBeTruthy()
  })
  it('an error row shows the first error line', () => {
    render(<TurnSummary running={false} startedAt={0} turn={{ endedAt: 5000 }} steps={[{ id: 'e', name: 'terminal', isError: true, result: '\nboom: failed\nmore' }]} />)
    fireEvent.click(screen.getByRole('button', { name: /1 step/ }))
    expect(screen.getByText('boom: failed')).toBeTruthy()
  })
})
