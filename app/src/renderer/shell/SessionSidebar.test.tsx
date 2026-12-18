import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import { App } from '../App'
import { mockChatApi } from '../chat/testApi'

const now = Math.floor(Date.now() / 1000)
const list = [
  { id: 's1', title: 'First', preview: null, lastActive: now - 60, source: 'desktop', profile: 'default' },
  { id: 's2', title: 'Second', preview: null, lastActive: now - 120, source: 'cli', profile: 'default' }
]
const DEFAULT_ROW = { id: 'd1', title: 'Nisso topic', preview: null, lastActive: now - 30, source: 'desktop', profile: 'default' }
const BOTS = [
  { name: 'ember', displayName: 'Ember', state: 'working' },
  { name: 'nim', displayName: 'Nim', state: 'idle' }
]
const COMPOSER = 'Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'

function mount(extra: Record<string, unknown> = {}, inbox: InboxItem[] = []) {
  const m = mockChatApi({ title: null })
  Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => inbox),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => BOTS),
    userName: vi.fn(async () => 'Kovács Anna'),
    cronJobs: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] as string[] })),
    setAppPrefs: vi.fn(async (p: unknown) => p),
    recentSessions: vi.fn(async () => list.map(({ profile: _p, ...r }) => r)),
    sessions: vi.fn(async (q: { profile?: string }) => (q.profile === 'ember' ? list.map((r) => ({ ...r, profile: 'ember' })) : q.profile === 'default' ? [DEFAULT_ROW] : [])),
    ...extra
  })
  return { ...m, api: m.api as typeof m.api & Record<'sessions' | 'inbox' | 'setAppPrefs' | 'getAppPrefs', ReturnType<typeof vi.fn>> }
}

const sidebar = () => screen.getByRole('navigation', { name: 'Sidebar' })
const main = () => within(screen.getByRole('main'))
const team = () => within(within(sidebar()).getByRole('region', { name: 'Team' }))
// A bot row opens the bot page; its chevron expands the latest conversations.
// The chevron is a sibling of the row button (no button inside a button).
const expand = async (name: string) => userEvent.click(within((await team().findByRole('button', { name })).parentElement!).getByRole('button', { name: /(Show|Hide) conversations/ }))

beforeEach(() => localStorage.clear())

test('structure: chip, new-conversation icon, search row, inbox / Home, Team, Tools, settings; no old tabs or big button', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  const sb = within(sidebar())
  expect(sb.getByRole('button', { name: /^Machine switcher: This Mac/ })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: 'New conversation' })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: /Search/ })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: 'Needs you' })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: 'Home' })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: 'Recent conversations' })).toHaveAttribute('aria-expanded', 'true')
  expect(sb.getByRole('button', { name: 'Tools' })).toBeInTheDocument()
  expect(sb.getByRole('button', { name: 'Settings' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Sessions' })).toBeNull()
  expect(screen.queryByRole('complementary', { name: 'Sessions' })).toBeNull()
  expect(await team().findByRole('button', { name: 'Ember' })).toBeInTheDocument()
  expect(team().getByRole('button', { name: 'Nim' })).toBeInTheDocument()
})

test('Tools lists the tools in order, Published apps included', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  const all = ['Bots', 'Scheduled jobs', 'Tasks', 'Documents', 'Published apps']
  const tools = within(sidebar()).getAllByRole('button').filter((b) => all.includes(b.getAttribute('aria-label') ?? ''))
  expect(tools.map((b) => b.getAttribute('aria-label'))).toEqual(all)
})

test('Recent conversations: grouped by day, the bot avatar on the right; clicking opens the chat tab', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  const row = await within(sidebar()).findByRole('button', { name: /Nisso topic/ })
  expect(row.closest('[role="group"]')?.getAttribute('aria-label')).toMatch(/^(Today|Yesterday|Past week|Older)$/)
  expect(row.lastElementChild).toHaveAttribute('title', 'Nisso')
  expect((await within(sidebar()).findByRole('button', { name: /First/ })).lastElementChild).toHaveAttribute('title', 'Ember')
  await userEvent.click(row)
  expect(await screen.findByRole('tab', { name: 'Nisso topic' })).toHaveAttribute('aria-selected', 'true')
  expect(m.api.chatOpen).toHaveBeenCalledWith('d1', 'default')
  expect(within(sidebar()).getByRole('button', { name: /Nisso topic/ })).toHaveAttribute('aria-current', 'true')
})

test('Recent collapses, and the state is remembered after a restart', async () => {
  mount()
  const { unmount } = render(<App />)
  await screen.findByRole('main')
  await within(sidebar()).findByRole('button', { name: /First/ })
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Recent conversations' }))
  expect(within(sidebar()).queryByRole('button', { name: /First/ })).toBeNull()
  unmount()
  render(<App />)
  await screen.findByRole('main')
  expect(within(sidebar()).getByRole('button', { name: 'Recent conversations' })).toHaveAttribute('aria-expanded', 'false')
})

test('Tools collapses and the state is remembered', async () => {
  mount()
  const { unmount } = render(<App />)
  await screen.findByRole('main')
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Tools' }))
  expect(within(sidebar()).queryByRole('button', { name: 'Kanban' })).toBeNull()
  unmount()
  render(<App />)
  await screen.findByRole('main')
  expect(within(sidebar()).queryByRole('button', { name: 'Kanban' })).toBeNull()
})

test('expanding a bot shows its conversations and the All conversations link; the row opens the chat', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  await expand('Ember')
  expect(await team().findByText('Second')).toBeInTheDocument()
  expect(m.api.sessions).toHaveBeenCalledWith({ profile: 'ember', offset: 0 })
  await userEvent.click(team().getByRole('button', { name: /Second/ }))
  expect(await screen.findByRole('tab', { name: 'Second' })).toHaveAttribute('aria-selected', 'true')
  await userEvent.click(team().getByRole('button', { name: /All conversations \(2\)/ }))
  expect(await screen.findByRole('heading', { name: /Conversations · Ember/ })).toBeInTheDocument()
})

test('a bot conversation keeps the old actions: rename and delete from the context menu', async () => {
  const m = mount({ sessionUpdate: vi.fn(async () => undefined), sessionDelete: vi.fn(async () => undefined) })
  render(<App />)
  await screen.findByRole('main')
  await expand('Ember')
  const row = await team().findByRole('button', { name: /Second/ })
  await userEvent.pointer({ keys: '[MouseRight]', target: row })
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
  const input = screen.getByRole('textbox', { name: 'New title' })
  await userEvent.clear(input)
  await userEvent.type(input, 'New name{Enter}')
  expect(m.api.sessionUpdate).toHaveBeenCalledWith('s2', 'ember', { title: 'New name' })
  await userEvent.pointer({ keys: '[MouseRight]', target: await team().findByRole('button', { name: /First/ }) })
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete .*\?/ }))
  expect(m.api.sessionDelete).toHaveBeenCalledWith('s1', 'ember')
})

test('Manage bots: the checkboxes hide and show bots, and the choice is saved', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  await team().findByRole('button', { name: 'Ember' })
  await userEvent.click(team().getByRole('button', { name: 'Manage bots' }))
  expect(team().getByText('Tick which bots stay in the sidebar.')).toBeInTheDocument()
  expect(team().getByRole('checkbox', { name: 'Nim' })).toHaveAttribute('aria-checked', 'true')
  await userEvent.click(team().getByRole('checkbox', { name: 'Nim' }))
  expect(team().getByRole('checkbox', { name: 'Nim' })).toHaveAttribute('aria-checked', 'false')
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: ['nim'] })
  await userEvent.click(team().getByRole('button', { name: 'Done' }))
  expect(team().queryByRole('button', { name: 'Nim' })).toBeNull()
  expect(team().queryByText(/hidden bot/)).toBeNull()
  await userEvent.click(team().getByRole('button', { name: 'Manage bots' }))
  await userEvent.click(team().getByRole('checkbox', { name: 'Nim' }))
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: [] })
})

test('right-click on a bot opens its menu; Hide from the sidebar hides it and saves the choice', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  const nim = await team().findByRole('button', { name: 'Nim' })
  fireEvent.contextMenu(nim)
  for (const label of ['New conversation', 'Show conversations', 'All conversations', 'Bot page', 'Hide from the sidebar']) {
    expect(screen.getByRole('menuitem', { name: label })).toBeInTheDocument()
  }
  await userEvent.click(screen.getByRole('menuitem', { name: 'Hide from the sidebar' }))
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: ['nim'] })
  expect(team().queryByRole('button', { name: 'Nim' })).toBeNull()
})

test('Team collapses and the state is remembered; an open bot has no Bot page button', async () => {
  mount()
  const { unmount } = render(<App />)
  await screen.findByRole('main')
  await expand('Ember')
  expect(team().queryByRole('button', { name: /Bot page/ })).toBeNull()
  await userEvent.click(team().getByRole('button', { name: 'Team' }))
  expect(team().queryByRole('button', { name: 'Ember' })).toBeNull()
  expect(team().queryByRole('button', { name: 'Manage bots' })).toBeNull()
  unmount()
  render(<App />)
  await screen.findByRole('main')
  expect(team().getByRole('button', { name: 'Team' })).toHaveAttribute('aria-expanded', 'false')
})

test('an open bot lists its conversations grouped by day like Recent, without avatars; the chevron is on the right', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  const ember = await team().findByRole('button', { name: 'Ember' })
  expect(ember.lastElementChild).toHaveClass('sb-chev-slot')
  await userEvent.click(within(ember.parentElement!).getByRole('button', { name: 'Show conversations' }))
  const block = ember.closest('.sb-bot') as HTMLElement
  const groups = await within(block).findAllByRole('group')
  expect(groups[0].getAttribute('aria-label')).toMatch(/^(Today|Yesterday|Past week|Older)$/)
  expect(block.querySelector('.sb-threads .bot-avatar, .sb-threads .sb-recent-bot')).toBeNull()
})

test('hidden bots come from the saved prefs; a new bot (not in the list) shows by default', async () => {
  mount({ getAppPrefs: vi.fn(async () => ({ hiddenBots: ['nim'] })), bots: vi.fn(async () => [...BOTS, { name: 'nova', displayName: 'Nova', state: 'idle' }]) })
  render(<App />)
  await screen.findByRole('main')
  await team().findByRole('button', { name: 'Ember' })
  expect(team().queryByRole('button', { name: 'Nim' })).toBeNull()
  expect(team().getByRole('button', { name: 'Nova' })).toBeInTheDocument()
})

test('all bots hidden: Team shows the empty state with Show', async () => {
  mount({ getAppPrefs: vi.fn(async () => ({ hiddenBots: ['default', 'ember', 'nim'] })) })
  render(<App />)
  await screen.findByRole('main')
  expect(await team().findByTestId('team-empty')).toHaveTextContent('All bots hidden · Show')
  await userEvent.click(team().getByRole('button', { name: 'Show' }))
  expect(team().getByRole('checkbox', { name: 'Ember' })).toBeInTheDocument()
})

test('a hidden bot with a to-do: the inbox counter is unchanged and the hidden row has a blue dot', async () => {
  const it: InboxItem = { key: 'kanban:b:t1', kind: 'blocked', title: 'Question', who: 'nim', at: now }
  mount({ getAppPrefs: vi.fn(async () => ({ hiddenBots: ['nim'] })) }, [it])
  render(<App />)
  await screen.findByRole('main')
  expect(await within(sidebar()).findByTestId('rail-badge')).toHaveTextContent('1')
  expect(await team().findByRole('img', { name: 'A hidden bot has something to do' })).toBeInTheDocument()
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Needs you' }))
  expect(await main().findByText('Question')).toBeInTheDocument()
})

test('a bot with a to-do shows the blue dot on its row', async () => {
  const it: InboxItem = { key: 'kanban:b:t1', kind: 'blocked', title: 'Question', who: 'ember', at: now }
  mount({}, [it])
  render(<App />)
  await screen.findByRole('main')
  const row = await team().findByRole('button', { name: 'Ember' })
  expect(within(row).getByRole('img', { name: 'Needs you' })).toBeInTheDocument()
  expect(within(team().getByRole('button', { name: 'Nim' })).queryByRole('img', { name: 'Needs you' })).toBeNull()
})

test('20+ bots with long names: the middle part scrolls, Tools stays in the DOM and reachable', async () => {
  const many = Array.from({ length: 24 }, (_, i) => ({ name: `bot${i}`, displayName: `Bot with a very long name ${i} ${'x'.repeat(40)}`, state: 'idle' }))
  mount({ bots: vi.fn(async () => many) })
  render(<App />)
  await screen.findByRole('main')
  await team().findByRole('button', { name: /very long name 0 / })
  const scroll = sidebar().querySelector('.sb-scroll') as HTMLElement
  expect(scroll).not.toBeNull()
  expect(scroll).toContainElement(within(sidebar()).getByRole('button', { name: 'Tools' }))
  expect(within(sidebar()).getByRole('button', { name: 'Settings' }).closest('.sb-scroll')).toBeNull()
})

test('the Search row opens the Cmd+K palette', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  await userEvent.click(within(sidebar()).getByRole('button', { name: /Search/ }))
  expect(await screen.findByRole('dialog', { name: 'Quick search' })).toBeInTheDocument()
})

test('"New conversation" opens a new-conversation chat tab and the created session joins the recent list', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'New conversation' }))
  expect(await screen.findByRole('tab', { name: 'New conversation' })).toHaveAttribute('aria-selected', 'true')
  expect(await screen.findByPlaceholderText(COMPOSER)).toBeInTheDocument()
  expect(m.api.chatOpen).not.toHaveBeenCalledWith('s1', 'default')
})

test('a new conversation starts with the primary bot, from the sidebar and from the tab strip', async () => {
  const m = mount()
  m.api.getAppPrefs.mockResolvedValue({ hiddenBots: [], primaryBot: 'ember' })
  render(<App />)
  await screen.findByRole('main')
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'New conversation' }))
  expect(await screen.findByPlaceholderText(/^Write to Ember…/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
  await waitFor(() => expect(screen.getAllByPlaceholderText(/^Write to Ember…/)).not.toHaveLength(0))
  expect(screen.queryByPlaceholderText(COMPOSER)).toBeNull()
})

test('Tasks opens as a page from Tools; Kanban and Usage are no longer tools', async () => {
  mount({ usage: vi.fn(async () => []), boards: vi.fn(async () => []), board: vi.fn(async () => ({ columns: [] })), onBoardChanged: vi.fn(() => () => {}) })
  render(<App />)
  await screen.findByRole('main')
  expect(within(sidebar()).queryByRole('button', { name: 'Coding' })).toBeNull()
  expect(within(sidebar()).queryByRole('button', { name: 'Kanban' })).toBeNull()
  expect(within(sidebar()).queryByRole('button', { name: 'Usage' })).toBeNull()
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Tasks' }))
  expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
  expect(within(sidebar()).getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page')
})

test('cron Open transcript opens that session as a tab; cron_output ids have no button', async () => {
  const cron = (runId: string): InboxItem => ({ key: `cron:j:${runId}`, kind: 'cron', title: 'Daily', who: 'cron', jobId: 'j', runId, summary: 'Done', at: now })
  const m = mount({}, [cron('cron_output:j:1')])
  const { unmount } = render(<App />)
  await screen.findByRole('main')
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  await userEvent.click(await within(await screen.findByRole('main')).findByRole('button', { name: /Scheduled job/ }))
  await waitFor(() => expect(document.querySelector('.detail')).not.toBeNull())
  expect(within(document.querySelector('.detail') as HTMLElement).getByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Open transcript' })).toBeNull()
  unmount()
  localStorage.clear()
  ;(m.api.inbox as ReturnType<typeof vi.fn>).mockResolvedValue([cron('sess_77')])
  render(<App />)
  await screen.findByRole('main')
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  await userEvent.click(await within(await screen.findByRole('main')).findByRole('button', { name: /Scheduled job/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'Open transcript' }))
  expect(m.api.chatOpen).toHaveBeenCalledWith('sess_77', 'default')
})

test('chat-approval item: Discuss embeds that session in the detail', async () => {
  const it: InboxItem = { key: 'chat:s2:srq-1', kind: 'chat-approval', title: 'Approval', who: 'nim', at: now, sessionId: 's2' }
  const inboxDiscussion = vi.fn(async () => ({ storedId: 's2', profile: 'nim' }))
  const m = mount({ bots: vi.fn(async () => [{ name: 'nim', displayName: 'Nim', state: 'idle' }]), inboxDiscussion }, [it])
  render(<App />)
  await screen.findByRole('main')
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  await userEvent.click(await within(await screen.findByRole('main')).findByRole('button', { name: /Approval/ }))
  expect(screen.queryByRole('button', { name: /Open the (session|conversation)/i })).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'Discuss' }))
  expect(inboxDiscussion).toHaveBeenCalledWith('chat:s2:srq-1')
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('s2', 'nim'))
  expect(await screen.findByRole('heading', { name: 'Discussion – Nim' })).toBeInTheDocument()
})

test('the user row shows the account full name; Bots is the first tool; a bot without description has no role line', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  const foot = sidebar().querySelector('.sb-foot') as HTMLElement
  expect(await within(foot).findByText('Kovács Anna')).toBeInTheDocument()
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Bots' }))
  expect(await screen.findByRole('heading', { name: 'Bots' })).toBeInTheDocument()
  expect(sidebar().querySelector('.sb-bot-role')).toBeNull()
})

test('Nisso is a bot in Team: first, expandable, with its conversations and All conversations (N); hideable like the others', async () => {
  const m = mount()
  render(<App />)
  await screen.findByRole('main')
  const names = (await team().findAllByRole('button', { name: /^(Nisso|Ember|Nim)$/ })).map((b) => b.getAttribute('aria-label'))
  expect(names).toEqual(['Nisso', 'Ember', 'Nim'])
  await expand('Nisso')
  expect(await team().findByText('Nisso topic')).toBeInTheDocument()
  expect(m.api.sessions).toHaveBeenCalledWith({ profile: 'default', offset: 0 })
  await userEvent.click(team().getByRole('button', { name: /All conversations \(1\)/ }))
  expect(await screen.findByRole('heading', { name: /Conversations · Nisso/ })).toBeInTheDocument()
  await userEvent.click(team().getByRole('button', { name: 'Manage bots' }))
  await userEvent.click(team().getByRole('checkbox', { name: 'Nisso' }))
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: ['default'] })
})

test('thread rows (under a bot and in Recent) show the unread dot and the Telegram icon', async () => {
  const fresh = [{ id: 'tg1', title: 'Telegram topic', preview: null, lastActive: now + 3600, source: 'telegram', profile: 'ember' }]
  mount({ sessions: vi.fn(async (q: { profile?: string }) => (q.profile === 'ember' ? fresh : [])) })
  render(<App />)
  await screen.findByRole('main')
  const recentRow = await within(sidebar()).findByRole('button', { name: /Telegram topic/ })
  expect(within(recentRow).getByRole('img', { name: 'New reply' })).toBeInTheDocument()
  expect(within(recentRow).getByRole('img', { name: /Telegram/ })).toBeInTheDocument()
  await expand('Ember')
  const threadRow = await team().findByRole('button', { name: /Telegram topic/ })
  expect(within(threadRow).getByRole('img', { name: 'New reply' })).toBeInTheDocument()
  expect(within(threadRow).getByRole('img', { name: /Telegram/ })).toBeInTheDocument()
})

test('All conversations without a bot context (not via a bot row) shows all bots with a bot filter', async () => {
  mount()
  render(<App />)
  await screen.findByRole('main')
  await expand('Ember')
  await userEvent.click(await team().findByRole('button', { name: /All conversations \(2\)/ }))
  expect(await screen.findByRole('heading', { name: /Conversations · Ember/ })).toBeInTheDocument()
  // Cmd+K: the page entry navigates without a bot, so the last-opened bot is not kept
  await userEvent.click(within(sidebar()).getByRole('button', { name: /Search/ }))
  const dialog = await screen.findByRole('dialog', { name: 'Quick search' })
  await userEvent.type(within(dialog).getByRole('combobox'), 'All conversations')
  await userEvent.click(await within(dialog).findByText('All conversations'))
  expect(await screen.findByRole('heading', { name: /Conversations · all bots/ })).toBeInTheDocument()
  expect(main().getByRole('combobox', { name: 'Bot filter' })).toHaveValue('all')
  expect(await main().findByText('Nisso topic')).toBeInTheDocument()
  expect(main().getByText('First')).toBeInTheDocument()
})

test('a new app version shows the blue "New version" pill by the name; it opens Settings › Updates', async () => {
  const ready = { phase: 'ready', version: '1.4.0', notesUrl: null, error: null, current: '1.3.0', percent: null, checkedAt: null, notes: null, autoDownload: true, enabled: true, manual: false }
  const subs = new Set<(s: unknown) => void>()
  const push = (s: unknown) => subs.forEach((cb) => cb(s))
  mount({ updateState: vi.fn(async () => ({ ...ready, phase: 'idle', version: null })), onUpdateState: vi.fn((cb: (s: unknown) => void) => (subs.add(cb), () => void subs.delete(cb))) })
  render(<App />)
  await screen.findByRole('main')
  const foot = sidebar().querySelector('.sb-foot') as HTMLElement
  await within(foot).findByText('Kovács Anna')
  expect(within(foot).queryByText('New version')).toBeNull()
  act(() => push(ready))
  const pill = await within(foot).findByRole('button', { name: 'New Nisso version: open Updates' })
  expect(pill).toHaveTextContent('New version')
  await userEvent.click(pill)
  expect(await screen.findByRole('heading', { name: 'Updates' })).toBeInTheDocument()
  expect(localStorage.getItem('nisso.settingsSection')).toBe('updates')
})

test('with the kanban off Tasks is not among the tools, and comes back when it is turned on', async () => {
  let push: (p: unknown) => void = () => {}
  mount({ getAppPrefs: vi.fn(async () => ({ hiddenBots: [], kanban: false })), onAppPrefs: vi.fn((cb: (p: unknown) => void) => ((push = cb), () => {})) })
  render(<App />)
  await screen.findByRole('main')
  await waitFor(() => expect(within(sidebar()).queryByRole('button', { name: 'Tasks' })).toBeNull())
  expect(within(sidebar()).getByRole('button', { name: 'Scheduled jobs' })).toBeInTheDocument()
  act(() => push({ hiddenBots: [], kanban: true }))
  expect(within(sidebar()).getByRole('button', { name: 'Tasks' })).toBeInTheDocument()
})
