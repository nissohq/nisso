import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../../shared/chat'
import { App } from '../../App'
import { mockChatApi } from '../../chat/testApi'

vi.mock('../../chat/panel/BotPlaceSettings', () => ({ BotPlaceSettings: ({ profile }: { profile: string }) => <div data-testid="place-settings">{profile}</div> }))

const now = Math.floor(Date.now() / 1000)
const bots = [
  { name: 'default', displayName: 'Nisso', state: 'idle' as const },
  { name: 'nim', displayName: 'Nim', state: 'working' as const, task: 'Build in the article', lastActive: now - 720 },
  { name: 'mira', displayName: 'Mira', state: 'idle' as const, lastActive: now - 3600 }
]
const row = (id: string, title: string, profile: string, source: string): SessionListItem => ({
  id, title, preview: null, lastActive: now - 60, source, profile
})
const chats = [row('n1', 'Blog template', 'nim', 'gui'), row('n2', 'Other topic', 'nim', 'cli')]
const runs = [row('r1', 'Acme W48: articles', 'nim', 'kanban'), row('r2', 'Morning runs', 'nim', 'cron')]

function mount(extra: Record<string, unknown> = {}) {
  const m = mockChatApi()
  const sessions = vi.fn(async (q: { profile?: string; automatic?: boolean }) =>
    q.profile === 'nim' ? (q.automatic ? runs : chats) : []
  )
  Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => bots),
    recentSessions: vi.fn(async () => []),
    sessions,
    cronJobs: vi.fn(async () => []),
    adminProfiles: vi.fn(async () => []),
    botLifecycle: vi.fn(async () => []),
    ...extra
  })
  return { ...m, sessions }
}

/** Opens a bot's settings page: its name in the sidebar's Team (the bot's home), then Settings. */
async function openBot(name: RegExp) {
  await screen.findByRole('main')
  const side = (await screen.findAllByRole('button', { name })).find((b) => !b.closest('main'))!
  await userEvent.click(side)
  await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: 'Settings' }))
}
const nav = () => screen.getByRole('navigation', { name: 'Bot sections' })

beforeEach(() => {
  localStorage.clear()
})

test('the page has the header and the section nav with counts', async () => {
  mount()
  render(<App />)
  await openBot(/Nim/)
  expect(await screen.findByRole('heading', { name: 'Nim' })).toBeInTheDocument()
  expect(screen.getByText(/Working: Build in the article/)).toBeInTheDocument()
  for (const s of ['Overview', 'Conversations', 'Runs', 'Usage', 'Personality', 'Model', 'Tools', 'Skills', 'MCP', 'Scheduled jobs', 'Keys', 'Memory'])
    expect(within(nav()).getByRole('button', { name: new RegExp(`^${s}`) })).toBeInTheDocument()
  expect(within(nav()).queryByRole('button', { name: /^Messaging/ })).toBeNull()
  expect(within(nav()).getByText('Settings')).toBeInTheDocument()
  await waitFor(() => expect(within(nav()).getByRole('button', { name: /^Conversations\s*2$/ })).toBeInTheDocument())
  expect(within(nav()).getByRole('button', { name: /^Runs\s*2$/ })).toBeInTheDocument()
})

test('Conversations lists interactive sessions and opens ChatView with the bot profile', async () => {
  const m = mount()
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Conversations/ }))
  await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: /Other topic/ }))
  expect(m.sessions).toHaveBeenCalledWith({ profile: 'nim', offset: 0 })
  expect(m.api.chatOpen).toHaveBeenCalledWith('n2', 'nim')
  const page = within(screen.getByRole('main'))
  await userEvent.click(page.getAllByRole('button', { name: 'New conversation' }).at(-1)!)
  expect(await screen.findByPlaceholderText('Write to Nim… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')).toBeInTheDocument()
})

test('Runs opens a read-only transcript and does not auto-select', async () => {
  const m = mount()
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Runs/ }))
  expect(await screen.findByText('Pick a run.')).toBeInTheDocument()
  expect(m.api.chatOpen).not.toHaveBeenCalledWith('r1', 'nim')
  m.api.chatOpen.mockImplementation(async (id: string) => ({
    storedId: id, profile: 'nim', title: 'Morning runs', rows: [], hasOlder: false, running: false, readOnly: 'automatic', pending: []
  }))
  await userEvent.click(await screen.findByRole('button', { name: /Morning runs/ }))
  expect(m.sessions).toHaveBeenCalledWith({ profile: 'nim', automatic: true, offset: 0 })
  expect(await screen.findByText('Transcript of an automatic run – read-only.')).toBeInTheDocument()
  expect(m.api.chatOpen).toHaveBeenCalledWith('r2', 'nim')
})

test('a chat picked in Conversations does not carry over to Runs (and back)', async () => {
  const m = mount()
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Conversations/ }))
  await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: /Other topic/ }))
  expect(m.api.chatOpen).toHaveBeenCalledWith('n2', 'nim')
  expect(screen.getByPlaceholderText('Search sessions…')).toBeInTheDocument()
  await userEvent.click(within(nav()).getByRole('button', { name: /^Runs/ }))
  expect(await screen.findByText('Pick a run.')).toBeInTheDocument()
  expect(screen.getByPlaceholderText('Search runs…')).toBeInTheDocument()
  expect(screen.queryByPlaceholderText(/Write to Nim/)).toBeNull()
  expect(within(document.querySelector('.sess-list-bot') as HTMLElement).queryByRole('button', { name: 'New conversation' })).toBeNull()
})

test('remembers the section per bot', async () => {
  mount()
  const { unmount } = render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Runs/ }))
  unmount()
  mount()
  render(<App />)
  await openBot(/Nim/)
  expect(await within(await screen.findByRole('navigation', { name: 'Bot sections' })).findByRole('button', { name: /^Runs/ })).toHaveAttribute('aria-current', 'page')
})

test('empty states of Conversations and Runs', async () => {
  mount({ sessions: vi.fn(async () => []) })
  render(<App />)
  await openBot(/Mira/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Conversations/ }))
  expect(await within(screen.getByRole('main')).findByText('No conversations yet.')).toBeInTheDocument()
  await userEvent.click(within(nav()).getByRole('button', { name: /^Runs/ }))
  expect(await screen.findByText('No runs.')).toBeInTheDocument()
  expect(screen.queryByText('Pick a run.')).toBeNull()
})

test('"‹ Bots" goes back to the list', async () => {
  mount()
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(await screen.findByRole('button', { name: '‹ Bots' }))
  expect(screen.queryByRole('navigation', { name: 'Bot sections' })).toBeNull()
})

test('leaving a section with unsaved Personality edits asks first', async () => {
  mount({
    adminSoul: vi.fn(async () => ({ content: '# Nim', exists: true })),
    adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effectiveContextLength: 0, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'm', provider: 'p', providers: [] }))
  })
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Personality/ }))
  const soul = await screen.findByLabelText('SOUL.md')
  await userEvent.type(soul, ' v2')
  expect(await screen.findByText('Unsaved change')).toBeInTheDocument()
  await userEvent.click(within(nav()).getByRole('button', { name: /^Model/ }))
  expect(confirm).toHaveBeenCalled()
  expect(screen.getByLabelText('SOUL.md')).toBeInTheDocument()
  confirm.mockReturnValue(true)
  await userEvent.click(within(nav()).getByRole('button', { name: /^Model/ }))
  expect(screen.queryByLabelText('SOUL.md')).toBeNull()
  confirm.mockRestore()
})

test('a paused bot shows the paused header and Resume resumes it', async () => {
  const botResume = vi.fn(async () => ({ ok: true }))
  mount({
    botResume,
    botLifecycle: vi.fn(async () => [{ name: 'nim', paused: true, pausedAt: Date.now() - 86_400_000, pausedJobs: ['j1'], gatewayRunning: false }])
  })
  render(<App />)
  await openBot(/Nim/)
  expect(await screen.findByText(/Paused · /)).toBeInTheDocument()
  await userEvent.click(within(document.querySelector('.bp-banner') as HTMLElement).getByRole('button', { name: 'Resume' }))
  expect(botResume).toHaveBeenCalledWith('nim')
})

test('a sleeping bot: Scheduled jobs offers Start gateway', async () => {
  const botGatewayStart = vi.fn(async () => ({ ok: true, already: true }))
  mount({
    botGatewayStart,
    botLifecycle: vi.fn(async () => [{ name: 'mira', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: false }])
  })
  render(<App />)
  await openBot(/Mira/)
  expect(await screen.findByText(/Asleep · the gateway is not/)).toBeInTheDocument()
  await userEvent.click(within(nav()).getByRole('button', { name: /^Scheduled jobs/ }))
  expect(await screen.findByText(/gateway is not running now, so its scheduled jobs do not run/)).toBeInTheDocument()
  await userEvent.click(await screen.findByRole('button', { name: 'Start gateway' }))
  expect(botGatewayStart).toHaveBeenCalledWith('mira')
  expect(await screen.findByText(/Already running\./)).toBeInTheDocument()
})

test('Tools keeps the Round 25 slot after the allowlist', async () => {
  mount({
    adminToolsets: vi.fn(async () => [{ name: 'web', label: 'Web', description: 'Search', platformLabel: 'CLI', enabled: false, configured: true, tools: [] }]),
    adminSetToolset: vi.fn(async () => {}),
    allowlistGet: vi.fn(async () => ['git status'])
  })
  render(<App />)
  await openBot(/Mira/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Tools/ }))
  expect(await screen.findByRole('switch', { name: 'On: Web search' })).toBeInTheDocument()
  expect(await screen.findByText('git status')).toBeInTheDocument()
  expect(screen.getByTestId('place-settings')).toHaveTextContent('mira')
})

test('Personality saves SOUL.md for the bot', async () => {
  const adminSaveSoul = vi.fn(async () => {})
  mount({ adminSoul: vi.fn(async () => ({ content: '# Nim', exists: true })), adminSaveSoul })
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Personality/ }))
  const soul = await screen.findByLabelText('SOUL.md')
  expect(soul).toHaveValue('# Nim')
  await userEvent.type(soul, '2')
  const save = within(screen.getByRole('region', { name: 'Personality' })).getAllByRole('button', { name: 'Save' }).at(-1)!
  await userEvent.click(save)
  await waitFor(() => expect(adminSaveSoul).toHaveBeenCalledWith('nim', '# Nim2'))
})

test('Tools toggles a toolset for the bot', async () => {
  const adminSetToolset = vi.fn(async () => {})
  mount({
    adminToolsets: vi.fn(async () => [{ name: 'web', label: 'Web', description: 'Search', platformLabel: 'CLI', enabled: false, configured: true, tools: [] }]),
    adminSetToolset,
    allowlistGet: vi.fn(async () => [])
  })
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Tools/ }))
  await userEvent.click(await screen.findByRole('switch', { name: 'On: Web search' }))
  await waitFor(() => expect(adminSetToolset).toHaveBeenCalledWith('web', true, 'nim'))
})

test('every section of the nav loads its data for the bot', async () => {
  const fns = {
    adminSkills: vi.fn(async () => []),
    adminMcp: vi.fn(async () => []),
    adminMemory: vi.fn(async () => []),
    adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effectiveContextLength: 0, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'm', provider: 'p', providers: [] })),
    adminEnvKeys: vi.fn(async () => []),
    usage: vi.fn(async () => [])
  }
  mount(fns)
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Skills/ }))
  await waitFor(() => expect(fns.adminSkills).toHaveBeenCalledWith('nim'))
  await userEvent.click(within(nav()).getByRole('button', { name: /^Model/ }))
  await waitFor(() => expect(fns.adminModelInfo).toHaveBeenCalledWith('nim'))
  await userEvent.click(within(nav()).getByRole('button', { name: /^Keys/ }))
  await waitFor(() => expect(fns.adminEnvKeys).toHaveBeenCalledWith('nim'))
  await userEvent.click(within(nav()).getByRole('button', { name: /^Usage/ }))
  await waitFor(() => expect(fns.usage).toHaveBeenCalledWith(7))
})

test('switching bots resets the chat: new conversation, right profile, the draft not carried over', async () => {
  const m = mount({ sessions: vi.fn(async () => []) })
  render(<App />)
  await openBot(/Nim/)
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Conversations/ }))
  const input = await screen.findByPlaceholderText('Write to Nim… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'unfinished text')
  const side = screen.getAllByRole('button', { name: /Mira/ }).find((b) => !b.closest('main'))!
  await userEvent.click(side)
  // The sidebar opens the bot's home; its settings page is one click away.
  await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: 'Settings' }))
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Bot sections' })).getByRole('button', { name: /^Conversations/ }))
  const next = await screen.findByPlaceholderText('Write to Mira… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  expect(next).toHaveValue('')
  await userEvent.type(next, 'x{Enter}')
  expect(m.api.chatCreate).toHaveBeenCalledWith('mira', undefined, undefined)
})

