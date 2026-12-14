import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { BotUsage } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { formatTokens, formatUsd, UsageSection } from './UsageSection'

const row = (profile: string, over: Partial<BotUsage> = {}): BotUsage => ({ profile, sessions: 10, tokens: 1_400_000, toolCalls: 20, costUsd: 14.2, daily: [], ...over }) as BotUsage

function mount(usage = vi.fn(async (days: number) => [row('default'), row('nim', { sessions: 5, tokens: 820_000, toolCalls: 2, costUsd: 0 })].map((r) => ({ ...r, days }))) as unknown) {
  window.nisso = { usage, bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'nim', displayName: 'Nim', state: 'idle' }]), botProfiles: vi.fn(async () => []), onConn: vi.fn(() => () => {}), adminModelOptions: vi.fn(async () => ({ model: '', provider: '', providers: [] })) } as unknown as NissoApi
  render(<UsageSection />)
  return usage as ReturnType<typeof vi.fn>
}

test('formats tokens and cost the Hungarian way', () => {
  expect(formatTokens(1_400_000)).toBe('1.4 M')
  expect(formatTokens(820_000)).toBe('820k')
  expect(formatUsd(14.2)).toBe('$14.20')
  expect(formatUsd(0)).toBe('–')
})

test('shows a per-bot table with a totals row and switches to 30 days', async () => {
  const usage = mount()
  const table = await screen.findByRole('table')
  expect(within(table).getByText('Nisso')).toBeInTheDocument()
  expect(within(table).getByText('Nim')).toBeInTheDocument()
  expect(within(table).getByText('Total')).toBeInTheDocument()
  expect(within(table).getAllByText('$14.20').length).toBe(2)
  expect(usage).toHaveBeenCalledWith(7)
  fireEvent.click(screen.getByRole('button', { name: '30 days' }))
  await waitFor(() => expect(usage).toHaveBeenCalledWith(30))
})

test('says so when there is no data', async () => {
  mount(vi.fn(async () => []))
  expect(await screen.findByText('No data for this period.')).toBeInTheDocument()
})
