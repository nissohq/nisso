import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { BotOverview } from '../../../shared/bots'
import { NavProvider, type Nav } from '../../shell/Nav'
import { article, OverviewSection } from './sections/OverviewSection'
import type { BotMeta } from './useBotMeta'

let data: BotOverview | null = null
vi.mock('../overview/useBotOverview', () => ({ useBotOverview: () => ({ data, loading: false, failed: false, reload: () => {} }) }))

const meta = (o: Partial<BotMeta> = {}): BotMeta => ({
  name: 'nim', displayName: 'Nim', role: 'Website check', state: 'idle', group: 'idle', life: undefined, statusText: 'Idle', waiting: 0, known: true, loaded: true, unavailable: false, ...o
})
const base: BotOverview = { now: [], does: [], reaches: [], asksBefore: [], week: null, setup: null, recent: [], partial: false }

function show(m: BotMeta, extra: Partial<Nav> = {}, onSection = vi.fn(), onResume = vi.fn()) {
  render(
    <NavProvider value={{ route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn(), ...extra }}>
      <OverviewSection meta={m} onSection={onSection} onResume={onResume} />
    </NavProvider>
  )
  return { onSection, onResume }
}

test('loading state until the overview arrives', () => {
  data = null
  show(meta())
  expect(screen.getByText('Loading…')).toBeInTheDocument()
})

test('rows of Most / Does / Reaches, with actions and a partial note', async () => {
  data = {
    ...base,
    now: [{ kind: 'waiting', title: 'Look at the schema', sub: 'Needs you', action: { label: 'Review', target: { inbox: 't1' } } }],
    does: [
      { kind: 'routine', title: 'Weekly report', sub: 'Mondays 8:00', badge: { text: '✓ dec. 7.', tone: 'ok' } },
      { kind: 'skills', title: '5 skill on', action: { label: 'Skills ›', target: { section: 'skills' } } }
    ],
    reaches: [{ kind: 'toolsets', title: 'Browser', badge: { text: 'Image: key missing', tone: 'warn' } }],
    partial: true
  }
  const navigate = vi.fn()
  const { onSection } = show(meta(), { navigate })
  expect(screen.getByText('Now')).toBeInTheDocument()
  expect(screen.getByText('✓ dec. 7.')).toBeInTheDocument()
  expect(screen.getByText('Image: key missing')).toBeInTheDocument()
  expect(screen.getByText('Some data did not load.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Review' }))
  expect(navigate).toHaveBeenCalledWith('inbox')
  await userEvent.click(screen.getByRole('button', { name: 'Skills ›' }))
  expect(onSection).toHaveBeenCalledWith('skills')
  await userEvent.click(screen.getByRole('button', { name: 'Scheduled jobs ›' }))
  expect(onSection).toHaveBeenCalledWith('cron')
})

test('a half-set-up bot gets the setup list and a banner', async () => {
  data = {
    ...base,
    setup: [
      { key: 'role', label: 'Name and role', done: true, section: 'personality' },
      { key: 'soul', label: 'Standing instructions', done: false, section: 'personality' },
      { key: 'channel', label: 'Channel', done: false, section: 'messaging' }
    ]
  }
  const { onSection } = show(meta())
  expect(screen.getByText(/Two steps are left/)).toBeInTheDocument()
  expect(screen.getByText('1 done, 2 to go.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
  expect(onSection).toHaveBeenCalledWith('messaging')
})

test('a paused bot: one banner with the one Resume (no paused row), routines counted from the pause, "az 1"', async () => {
  data = {
    ...base,
    now: [{ kind: 'paused', title: 'Paused', action: { label: 'Resume', target: { section: 'overview' } } }],
    does: [{ kind: 'routine', title: 'No scheduled jobs yet.' }],
    reaches: [{ kind: 'channel', title: 'Telegram', badge: { text: 'paused', tone: 'warn' } }]
  }
  const life = { name: 'nim', paused: true, pausedAt: 1, pausedJobs: ['j1'], gatewayRunning: false }
  const { onResume } = show(meta({ group: 'paused', life }))
  expect(screen.getByText(/is paused: it does not answer on Telegram/)).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(1)
  expect(screen.queryByText('Paused')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Resume' }))
  expect(onResume).toHaveBeenCalled()
})

test('paused without routines stopped: no routine count', () => {
  data = { ...base, does: [{ kind: 'routine', title: 'No scheduled jobs yet.' }] }
  show(meta({ group: 'paused', life: { name: 'nim', paused: true, pausedAt: 1, pausedJobs: [], gatewayRunning: false } }))
  expect(screen.getByText('Nim is paused. You can still write to it here in the app.')).toBeInTheDocument()
})

test('the article follows the number', () => {
  expect([1, 2, 5, 10, 50, 100, 500, 1000, 1500, 2000].map(article)).toEqual(['az', 'a', 'az', 'a', 'az', 'a', 'az', 'az', 'az', 'a'])
})

test('the checklist: done routine offers Run now, First conversation offers Try it', async () => {
  const cronTrigger = vi.fn(async () => ({}))
  window.nisso = { cronTrigger } as never
  data = {
    ...base,
    setup: [
      { key: 'routine', label: 'Scheduled job', done: true, section: 'cron', sub: 'Weekly report · Monday 8:00', job: { id: 'j1', profile: 'nim' } },
      { key: 'chat', label: 'First conversation', done: false, section: 'conversations' }
    ]
  }
  const openSession = vi.fn()
  show(meta(), { openSession })
  expect(screen.getByText('Weekly report · Monday 8:00')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Run now' }))
  expect(cronTrigger).toHaveBeenCalledWith('j1', 'nim')
  await userEvent.click(screen.getByRole('button', { name: 'Try it' }))
  expect(openSession).toHaveBeenCalledWith('', 'nim')
})

test('a paused badge is told by its flag, not its text (rows built before a language switch keep their old text)', () => {
  data = {
    ...base,
    reaches: [
      { kind: 'channel', title: 'Telegram', badge: { text: 'paused', tone: 'warn', paused: true } },
      { kind: 'channel', title: 'Discord', badge: { text: 'paused', tone: 'warn' } }
    ]
  }
  const { container } = render(
    <NavProvider value={{ route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }}>
      <OverviewSection meta={meta()} onSection={vi.fn()} onResume={vi.fn()} />
    </NavProvider>
  )
  expect(container.querySelector('.st-meta')?.textContent).toBe('paused')
  expect(container.querySelector('.bp-chip')?.textContent).toBe('paused')
})
