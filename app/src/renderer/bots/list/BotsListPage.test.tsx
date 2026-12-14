import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../../shared/ipc'
import { NavProvider, type Nav } from '../../shell/Nav'
import { BotsListPage } from './BotsListPage'

const now = Math.floor(Date.now() / 1000)
const BOTS = [
  { name: 'default', displayName: 'Nisso', state: 'stuck' as const, task: 'Meta account' },
  { name: 'vesper', displayName: 'Vesper', state: 'working' as const, task: 'Search Console', lastActive: now - 720 },
  { name: 'mira', displayName: 'Mira', state: 'idle' as const },
  { name: 'basil', displayName: 'Basil', state: 'idle' as const },
  { name: 'sage', displayName: 'Sage', state: 'idle' as const },
  { name: 'nim', displayName: 'Nim', state: 'idle' as const }
]
const LIFE = [
  { name: 'basil', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: false },
  { name: 'sage', paused: true, pausedAt: Date.now() - 3600_000, pausedJobs: [], gatewayRunning: false }
]

function mount(over: Record<string, unknown> = {}, prefs: string[] = ['nim']) {
  const nav: Nav = { route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  const api = {
    bots: vi.fn(async () => BOTS),
    onConn: vi.fn(() => () => {}),
    botLifecycle: vi.fn(async () => LIFE),
    inbox: vi.fn(async () => [{ key: 'k', kind: 'blocked', title: 'Question', who: 'vesper', at: 1 }]),
    onInbox: vi.fn(() => () => {}),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: prefs })),
    setAppPrefs: vi.fn(async (p: { hiddenBots: string[] }) => p),
    adminProfiles: vi.fn(async () => BOTS.map((b) => ({ name: b.name, displayName: b.displayName, isDefault: b.name === 'default', model: 'claude-x', provider: 'a', skillCount: 1, description: `${b.displayName} role. A longer description.` }))),
    usage: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    adminMessagingPlatforms: vi.fn(async () => []),
    adminSkills: vi.fn(async () => []),
    adminMcpServers: vi.fn(async () => []),
    adminToolsets: vi.fn(async () => []),
    adminEnvKeys: vi.fn(async () => []),
    allowlistGet: vi.fn(async () => []),
    adminSoul: vi.fn(async () => ({ content: 'x', exists: true })),
    sessions: vi.fn(async () => []),
    botAvatar: vi.fn(async () => null),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(
    <NavProvider value={nav}>
      <BotsListPage />
    </NavProvider>
  )
  return { api, nav }
}

beforeEach(() => localStorage.clear())

const groupLabels = () => screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'))

test('groups by state in order, hides empty groups, and puts the main bot first', async () => {
  mount()
  await screen.findByRole('region', { name: 'Stuck' })
  expect(groupLabels()).toEqual(['Stuck', 'Working', 'Idle', 'Asleep', 'Paused'])
  expect(within(screen.getByRole('region', { name: 'Stuck' })).getByText('Nisso')).toBeInTheDocument()
  expect(within(screen.getByRole('region', { name: 'Asleep' })).getByText('Basil')).toBeInTheDocument()
  expect(within(screen.getByRole('region', { name: 'Paused' })).getByText(/Paused · /)).toBeInTheDocument()
  expect(screen.getByText('6 bots · 1 working')).toBeInTheDocument() // hidden Nim is in the count
})

test('the filter chips show counts and filter', async () => {
  mount()
  await screen.findByRole('region', { name: 'Stuck' })
  expect(screen.getByRole('tab', { name: 'All 6' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Working 1' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Needs you 1' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('tab', { name: 'Needs you 1' }))
  expect(groupLabels()).toEqual(['Working'])
})

test('search filters by name and role; no match says No such bot.', async () => {
  mount()
  await screen.findByRole('region', { name: 'Stuck' })
  await userEvent.type(screen.getByRole('textbox', { name: 'Search bots' }), 'mira')
  expect(screen.queryByText('Vesper')).toBeNull()
  expect(screen.getByText('Mira')).toBeInTheDocument()
  await userEvent.clear(screen.getByRole('textbox', { name: 'Search bots' }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Search bots' }), 'zzz')
  expect(await screen.findByText('No such bot.')).toBeInTheDocument()
})

test('hidden bots are collapsed at the bottom and can be shown', async () => {
  mount()
  await screen.findByRole('region', { name: 'Stuck' })
  expect(screen.queryByText('Nim')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /1 hidden bot · Show/ }))
  const g = screen.getByRole('region', { name: 'Hidden in the sidebar' })
  expect(within(g).getByText('Nim')).toBeInTheDocument()
  expect(within(g).getByText('Hidden')).toBeInTheDocument()
})

test('Manage sidebar is a checklist that writes hiddenBots', async () => {
  const { api } = mount()
  await screen.findByRole('region', { name: 'Stuck' })
  await userEvent.click(screen.getByRole('button', { name: 'Manage sidebar' }))
  expect(screen.getByText(/Tick which bots appear in the sidebar/)).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: 'Nim in the sidebar' })).toHaveAttribute('aria-checked', 'false')
  await userEvent.click(screen.getByRole('checkbox', { name: 'Mira in the sidebar' }))
  await waitFor(() => expect(api.setAppPrefs).toHaveBeenCalledWith({ hiddenBots: ['nim', 'mira'] }))
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(screen.getByRole('tab', { name: 'All 6' })).toBeInTheDocument()
})

test('no connection: red bar with Try again and a calm count line', async () => {
  const { api } = mount({ bots: vi.fn(async () => Promise.reject(new Error('down'))) })
  expect(await screen.findByRole('alert')).toHaveTextContent('The engine cannot be reached on this Mac.')
  expect(screen.getByText('0 bots · no connection')).toBeInTheDocument()
  // the bots can't be written offline: no new bot from here (Bots-failure has none)
  expect(screen.queryByRole('button', { name: /New bot/ })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(api.bots.mock.calls.length).toBeGreaterThan(1))
})

test('New bot opens the dialog hook, a row opens the panel, Bot page › opens the bot, Esc closes', async () => {
  const { nav } = mount()
  await screen.findByRole('region', { name: 'Stuck' })
  await userEvent.click(screen.getByRole('button', { name: 'Vesper' }))
  const panel = await screen.findByRole('complementary', { name: 'Bot overview' })
  expect(localStorage.getItem('nisso.lastBot')).toBe('"vesper"')
  await userEvent.click(within(panel).getByRole('button', { name: 'Bot page ›' }))
  expect(nav.openBot).toHaveBeenCalledWith('vesper')
  await userEvent.click(within(panel).getByRole('button', { name: 'New conversation' }))
  expect(nav.openSession).toHaveBeenCalledWith('', 'vesper')
  // an open menu takes the Esc: the panel stays
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  document.body.appendChild(menu)
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('complementary', { name: 'Bot overview' })).toBeInTheDocument()
  menu.remove()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('complementary', { name: 'Bot overview' })).toBeNull()
})

test('the row meta line shows model, channels, routines and the weekly cost', async () => {
  mount({
    usage: vi.fn(async () => [{ profile: 'vesper', sessions: 1, toolCalls: 1, tokens: 1, costUsd: 5.8, daily: [] }]),
    cronJobs: vi.fn(async () => [{ id: 'j', name: 'J', profile: 'vesper', prompt: '', schedule: { kind: '', expr: '', display: '' }, schedule_display: '', enabled: true }]),
    adminMessagingPlatforms: vi.fn(async () => [{ id: 't', name: 'Telegram', enabled: true, configured: true, gatewayRunning: true, state: 'connected', errorMessage: null, envVars: [], description: '', docsUrl: null }])
  })
  expect(await screen.findByText('claude-x · Telegram · 1 scheduled · $5.80 this week')).toBeInTheDocument()
})
