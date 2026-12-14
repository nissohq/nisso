import { fireEvent, render, screen, within } from '@testing-library/react'
import type { BotUsage } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { UsagePanel, padDaily } from './UsagePanel'

const row = (profile: string, o: Partial<BotUsage> = {}): BotUsage => ({ profile, sessions: 2, toolCalls: 5, tokens: 12345, costUsd: 0.5, daily: [], ...o })

function mount(usage: NissoApi['usage']) {
  window.nisso = {
    usage,
    bots: vi.fn(async () => [
      { name: 'nim', displayName: 'Nim', state: 'idle' },
      { name: 'mira', displayName: 'Mira', state: 'idle' }
    ]),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {})
  } as unknown as NissoApi
  render(<UsagePanel profile="nim" />)
}

test('table per bot with a totals row', async () => {
  mount(vi.fn(async () => [row('nim'), row('mira', { sessions: 3, toolCalls: 1, tokens: 100, costUsd: 0.25 })]))
  const t = await screen.findByRole('table')
  expect(await within(t).findByText('Mira')).toBeInTheDocument()
  const total = within(t).getByText('Total').closest('tr')!
  expect(within(total).getByText('5')).toBeInTheDocument()
  expect(within(total).getByText('6')).toBeInTheDocument()
  expect(within(total).getByText('$0.750')).toBeInTheDocument()
})

test('zero cost shows a dash and the note', async () => {
  mount(vi.fn(async () => [row('nim', { costUsd: 0 })]))
  expect(await screen.findByText(/this provider reports no cost/)).toBeInTheDocument()
  expect(screen.getAllByText('–').length).toBeGreaterThan(0)
})

test('one failed profile leaves the others visible', async () => {
  mount(vi.fn(async () => [row('nim'), row('mira', { failed: true, sessions: 0, toolCalls: 0, tokens: 0, costUsd: 0 })]))
  const t = await screen.findByRole('table')
  expect(await within(t).findByText('Could not load.')).toBeInTheDocument()
  expect(within(t).getByText('Nim')).toBeInTheDocument()
})

test('30 nap reloads', async () => {
  const usage = vi.fn(async () => [row('nim')])
  mount(usage)
  await screen.findByRole('table')
  fireEvent.click(screen.getByRole('button', { name: '30 days' }))
  await vi.waitFor(() => expect(usage).toHaveBeenLastCalledWith(30))
})

test('padDaily fills missing days up to today', () => {
  const out = padDaily([{ date: '2026-12-09', tokens: 7, costUsd: 0 }], 3, new Date(2026, 11, 9, 15))
  expect(out).toEqual([
    { date: '2026-12-07', tokens: 0 },
    { date: '2026-12-08', tokens: 0 },
    { date: '2026-12-09', tokens: 7 }
  ])
})
