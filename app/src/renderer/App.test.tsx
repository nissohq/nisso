import { openBotsPage } from './test-utils/nav'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../shared/inbox'
import type { NissoApi } from '../shared/ipc'
import { App } from './App'
import { InboxPage } from './pages/InboxPage'
import { PaneHostProvider } from './shell/PaneHost'
import { setSettingsSection } from './settings/sectionStore'
import { unreadStore } from './sessions/unread'

const now = Math.floor(Date.now() / 1000)
const items: InboxItem[] = [
  { key: 'kanban:main:t1', kind: 'approval', title: 'SEO audit', who: 'alfa', board: 'main', taskId: 't1', at: now - 60 },
  { key: 'cron:j:r', kind: 'failed', title: 'Daily summary', who: 'cron', jobId: 'j', runId: 'r', summary: 'Finished', escalated: true, at: now - 30 },
  { key: 'cron:j:old', kind: 'cron', title: 'Old', who: 'cron', jobId: 'j', runId: 'old', at: now - 3 * 24 * 3600 }
]

function mock() {
  let openItem: ((key: string) => void) | null = null
  let openHome: (() => void) | null = null
  const api = {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => items),
    onInbox: vi.fn(() => () => {}),
    bots: vi.fn(async () => []),
    recentSessions: vi.fn(async () => []),
    stuckTasks: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'SEO audit', status: 'review' }, comments: [], attachments: [] })),
    attachmentDataUrl: vi.fn(async () => ''),
    onOpenItem: vi.fn((cb: (key: string) => void) => {
      openItem = cb
      return () => { openItem = null }
    }),
    onOpenHome: vi.fn((cb: () => void) => {
      openHome = cb
      return () => { openHome = null }
    })
  } as unknown as NissoApi
  window.nisso = api
  return { api, fire: (key: string) => act(() => openItem?.(key)), fireHome: () => act(() => openHome?.()) }
}

test('onOpenItem shows that item in the inbox detail area (no tab), switching to inbox', async () => {
  const m = mock()
  render(<App />)
  await screen.findByText('Done')
  await openBotsPage()
  expect(screen.queryByText('Done')).toBeNull()
  // The Bots list's filter chips are role=tab; no pane tab is open.
  expect(screen.queryAllByRole('tab').filter((t) => !t.classList.contains('bl-chip'))).toHaveLength(0)
  m.fire('cron:j:r')
  const panel = await screen.findByRole('region', { name: 'Item details' })
  expect(within(panel).getByText('Finished')).toBeInTheDocument()
  expect(screen.queryByRole('tab')).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Needs you' }).some((b) => b.getAttribute('aria-current') === 'page')).toBe(true)
})

test('onOpenItem for a key not yet in the inbox shows it once it arrives', async () => {
  const m = mock()
  const inboxListeners = new Set<(i: InboxItem[]) => void>()
  const push = (i: InboxItem[]) => inboxListeners.forEach((cb) => cb(i))
  ;(m.api.onInbox as ReturnType<typeof vi.fn>).mockImplementation((cb: (i: InboxItem[]) => void) => {
    inboxListeners.add(cb)
    return () => void inboxListeners.delete(cb)
  })
  render(<App />)
  await screen.findByText('Done')
  m.fire('cron:j:new')
  expect(screen.queryByRole('tab')).toBeNull()
  expect(screen.queryByRole('region', { name: 'Item details' })).toBeNull()
  const fresh: InboxItem = { key: 'cron:j:new', kind: 'failed', title: 'Fresh', who: 'cron', summary: 'Just ran', at: now }
  act(() => push([fresh, ...items]))
  const panel = await screen.findByRole('region', { name: 'Item details' })
  expect(within(panel).getByText('Just ran')).toBeInTheDocument()
})

test('rail badge shows badgeCount of the inbox', async () => {
  mock()
  render(<App />)
  expect(await screen.findByTestId('rail-badge')).toHaveTextContent('2')
})

test('what the edge tab asks for opens here: an item in Needs you, a conversation as a tab', async () => {
  const m = mock()
  let ask: (t: object) => void = () => {}
  Object.assign(m.api, { onEdgeTarget: vi.fn((cb: typeof ask) => ((ask = cb), () => {})) })
  render(<App />)
  await screen.findByText('Done')
  act(() => ask({ kind: 'item', key: 'cron:j:r' }))
  expect(await screen.findByRole('region', { name: 'Item details' })).toBeInTheDocument()
  act(() => ask({ kind: 'task', board: 'main', taskId: 't1' }))
  expect(await screen.findByRole('tab', { name: /SEO audit|Task/ })).toBeInTheDocument()
  act(() => ask({ kind: 'file', path: '/x/report.md' }))
  expect(await screen.findByRole('tab', { name: /report\.md/ })).toBeInTheDocument()
  act(() => ask({ kind: 'session', id: '', profile: 'ember' }))
  expect(await screen.findByRole('tab', { name: /New chat|New conversation/ })).toBeInTheDocument()
})

test('unsubscribes from onOpenItem on unmount', async () => {
  const m = mock()
  const { unmount } = render(<App />)
  await screen.findByText('Done')
  unmount()
  // A fired event after unmount must be a no-op (listener removed).
  m.fire('cron:j:r')
  expect(screen.queryByRole('tab')).toBeNull()
})

test('inbox: a click selects the item; the back button deselects it', async () => {
  mock()
  const onSelect = vi.fn()
  const open = vi.fn()
  const { rerender } = render(
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }}>
      <InboxPage items={items} selectedKey={null} onSelect={onSelect} />
    </PaneHostProvider>
  )
  await userEvent.click(screen.getByRole('button', { name: /SEO audit/ }))
  expect(onSelect).toHaveBeenCalledWith('kanban:main:t1')
  expect(open).not.toHaveBeenCalled()
  rerender(
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }}>
      <InboxPage items={items} onSelect={onSelect} selectedKey="kanban:main:t1" />
    </PaneHostProvider>
  )
  expect(await screen.findByRole('region', { name: 'Item details' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Needs you/ }))
  expect(onSelect).toHaveBeenLastCalledWith(null)
})

test('onOpenHome (summary notification) switches to Home without opening the pane', async () => {
  const m = mock()
  render(<App />)
  await screen.findByText('Done')
  await openBotsPage()
  m.fireHome()
  expect(await screen.findByText('Done')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
  expect(screen.queryByRole('tab')).toBeNull()
})

test('an item tab closes when the item leaves the inbox', async () => {
  const m = mock()
  const inboxListeners = new Set<(i: InboxItem[]) => void>()
  const push = (i: InboxItem[]) => inboxListeners.forEach((cb) => cb(i))
  ;(m.api.onInbox as ReturnType<typeof vi.fn>).mockImplementation((cb: (i: InboxItem[]) => void) => {
    inboxListeners.add(cb)
    return () => void inboxListeners.delete(cb)
  })
  render(<App />)
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  fireEvent.click(await screen.findByRole('button', { name: /Scheduled job(?!s)/ }), { metaKey: true })
  expect(await screen.findByRole('tab', { name: 'Daily summary' })).toBeInTheDocument()
  act(() => push(items.filter((i) => i.key !== 'cron:j:r')))
  expect(screen.queryByRole('tab', { name: 'Daily summary' })).toBeNull()
})

test('Cmd+click opens the item as a top tab', async () => {
  mock()
  render(<App />)
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  const row = await screen.findByRole('button', { name: /SEO audit/ })
  fireEvent.click(row, { metaKey: true })
  const list = screen.getByRole('tablist')
  expect(within(list).getByRole('tab', { name: 'SEO audit' })).toBeInTheDocument()
})

test('restores tabs from storage but drops items that are gone', async () => {
  localStorage.setItem(
    'nisso.pane.v1',
    JSON.stringify({
      tabs: [
        { id: 'a', kind: 'item', itemKey: 'cron:j:r', title: 'Daily summary' },
        { id: 'b', kind: 'item', itemKey: 'gone', title: 'Gone' }
      ],
      active: 'a'
    })
  )
  mock()
  render(<App />)
  expect(await screen.findByText('Finished')).toBeInTheDocument()
  expect(screen.queryByRole('tab', { name: 'Gone' })).toBeNull()
})


test('an unknown inbox (fallback null) keeps restored item tabs', async () => {
  const saved = JSON.stringify({
    tabs: [{ id: 'a', kind: 'item', itemKey: 'cron:j:r', title: 'Daily summary' }],
    active: 'a'
  })
  localStorage.setItem('nisso.pane.v1', saved)
  const m = mock()
  ;(m.api.inbox as ReturnType<typeof vi.fn>).mockResolvedValue(null)
  ;(m.api.getConn as ReturnType<typeof vi.fn>).mockResolvedValue({ server: 'down', auth: 'signed-out' })
  render(<App />)
  expect(await screen.findByRole('tab', { name: 'Daily summary' })).toBeInTheDocument()
  await act(async () => {})
  expect(screen.getByRole('tab', { name: 'Daily summary' })).toBeInTheDocument()
  expect(JSON.parse(localStorage.getItem('nisso.pane.v1')!).tabs).toHaveLength(1)
})


test('the dev-only open-file event opens a file tab in dev, and is ignored in a production build', async () => {
  localStorage.removeItem('nisso.pane.v1')
  const m = mock()
  Object.assign(m.api, { fsRead: vi.fn(async (path: string) => ({ path, kind: 'text', mime: 'text/plain', size: 1, text: 'x' })) })
  vi.stubEnv('DEV', false)
  try {
    const prod = render(<App />)
    await screen.findByText('Done')
    act(() => void window.dispatchEvent(new CustomEvent('nisso:dev-open-file', { detail: { path: '/r/a.md' } })))
    expect(screen.queryByRole('tab', { name: 'a.md' })).toBeNull()
    prod.unmount()
  } finally {
    vi.unstubAllEnvs()
  }
  render(<App />)
  await screen.findByText('Done')
  act(() => void window.dispatchEvent(new CustomEvent('nisso:dev-open-file', { detail: { path: '/r/a.md' } })))
  expect(await screen.findByRole('tab', { name: 'a.md' })).toBeInTheDocument()
})

test('Home no longer polls stuckTasks', async () => {
  const m = mock()
  render(<App />)
  await screen.findByText('Done')
  expect(m.api.stuckTasks).not.toHaveBeenCalled()
})

test('the sidebar inbox shows the list even if an item was open before', async () => {
  const m = mock()
  render(<App />)
  await screen.findByText('Done')
  m.fire('cron:j:r')
  await screen.findByRole('region', { name: 'Item details' })
  await userEvent.click(screen.getByRole('button', { name: 'Tasks' }))
  await userEvent.click(screen.getAllByRole('button', { name: /^Needs you/ })[0])
  expect(await screen.findByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Item details' })).toBeNull()
})

test('Cmd+K opens the quick search palette in the app', async () => {
  mock()
  ;(window.nisso as any).botProfiles = vi.fn(async () => [])
  ;(window.nisso as any).cronJobs = vi.fn(async () => [])
  ;(window.nisso as any).boards = vi.fn(async () => [])
  ;(window.nisso as any).searchFiles = vi.fn(async () => [])
  render(<App />)
  await screen.findByText('Done')
  expect(screen.queryByRole('dialog', { name: 'Quick search' })).toBeNull()
  await act(async () => void fireEvent.keyDown(window, { key: 'k', metaKey: true }))
  expect(await screen.findByRole('dialog', { name: 'Quick search' })).toBeInTheDocument()
})

describe('first-run wizard gate (28)', () => {
  const withPrefs = (getAppPrefs: unknown, extra: Record<string, unknown> = {}) => {
    const m = mock()
    Object.assign(m.api, {
      getAppPrefs,
      onboardingState: vi.fn(async () => ({ status: 'pending', step: 'owner', steps: ['owner', 'mode'], mode: 'builtin', draft: { memory: true, assistantName: 'Nisso', tone: null, business: '', team: [], firstMessage: null }, detection: null })),
      onOnboardingState: vi.fn(() => () => {}),
      engineInfo: vi.fn(async () => ({ mode: 'builtin', corePack: { installed: 'c' }, install: { running: false, error: null } })),
      onEngineInfo: vi.fn(() => () => {}),
      onEngineProgress: vi.fn(() => () => {}),
      ...extra
    })
    return m
  }
  const prefs = (onboardingStatus: string) => vi.fn(async () => ({ ownerName: 'Anna', languageResolved: 'hu', documentRoots: [], onboardingStatus }))

  test('pending onboarding shows the wizard instead of the shell', async () => {
    withPrefs(prefs('pending'))
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Your name' })).toBeInTheDocument()
    expect(screen.queryByText('Done')).toBeNull()
  })

  test('done shows the shell (the existing owner never sees the wizard)', async () => {
    const m = withPrefs(prefs('done'))
    render(<App />)
    await screen.findByText('Done')
    expect(screen.queryByRole('heading', { name: 'Your name' })).toBeNull()
    expect(m.api.onboardingState).not.toHaveBeenCalled()
  })

  test('prefs that fail to load (fallback mode) show the shell, not the wizard', async () => {
    withPrefs(vi.fn(async () => {
      throw new Error('startup failed')
    }))
    render(<App />)
    await screen.findByText('Done')
    expect(screen.queryByRole('heading', { name: 'Your name' })).toBeNull()
  })

  test('a pushed in-progress state (Run the setup again) opens the wizard; done returns to the shell', async () => {
    let push: ((s: unknown) => void) | null = null
    withPrefs(prefs('done'), {
      onOnboardingState: vi.fn((cb: (s: unknown) => void) => {
        push = cb
        return () => {}
      })
    })
    render(<App />)
    await screen.findByText('Done')
    act(() => push?.({ status: 'in-progress', step: 'owner', steps: ['owner', 'mode'], mode: 'external', draft: { memory: true, assistantName: 'Nisso', tone: null, business: '', team: [], firstMessage: null }, detection: null }))
    expect(await screen.findByRole('heading', { name: 'Your name' })).toBeInTheDocument()
  })
})

test('after the wizard finishes, the first chat opens once (nisso.onboarding.openSession)', async () => {
  const m = mock()
  sessionStorage.setItem('nisso.onboarding.openSession', 's42')
  Object.assign(m.api, {
    getAppPrefs: vi.fn(async () => ({ ownerName: 'Anna', languageResolved: 'hu', documentRoots: [], onboardingStatus: 'in-progress' })),
    // The main side already finished: the wizard closes right away.
    onboardingState: vi.fn(async () => ({ status: 'done', step: 'firstTask', steps: ['firstTask'], mode: 'builtin', draft: { memory: true, assistantName: 'Nisso', tone: null, business: '', team: [], firstMessage: null }, detection: null, teamCreated: [] })),
    onOnboardingState: vi.fn(() => () => {}),
    engineInfo: vi.fn(async () => ({ mode: 'builtin', corePack: { installed: 'c' }, install: { running: false, error: null } })),
    onEngineInfo: vi.fn(() => () => {}),
    onEngineProgress: vi.fn(() => () => {}),
    chatOpen: vi.fn(async () => ({ storedId: 's42', profile: 'default', title: null, rows: [], hasOlder: false, running: false })),
    onChatEvent: vi.fn(() => () => {}),
    onChatRequest: vi.fn(() => () => {}),
    chatStatus: vi.fn(async () => 'live'),
    onChatStatus: vi.fn(() => () => {}),
    chatClose: vi.fn(async () => undefined)
  })
  render(<App />)
  await waitFor(() => expect((m.api as any).chatOpen).toHaveBeenCalledWith('s42', 'default'))
  expect(screen.queryByRole('heading', { name: 'Your name' })).toBeNull()
  expect(sessionStorage.getItem('nisso.onboarding.openSession')).toBeNull()
})

describe("a lent bot and this machine's engine", () => {
  const id = '0123456789abcdef'
  const bot = { share: 'aaaa000000000001', name: 'Researcher', description: '', avatar: null, state: 'ready', rules: { memory: 'own', folder: null, terminal: false, webSearch: false, mcp: [] }, dailyLimit: 50, remaining: 50 }
  const lent = { id, url: 'https://x.ts.net', state: 'live', hostName: 'Oscar', guestName: 'Anna', number: null, expiresAt: null, bots: [bot], lastSeenAt: 1 }

  test('signed out: the own bots need the sign-in, the lent ones do not', async () => {
    const { api } = mock()
    let guestChanged: ((l: unknown[]) => void) | null = null
    let conn: ((c: unknown) => void) | null = null
    Object.assign(api, {
      getConn: async () => ({ server: 'up', auth: 'signed-out' }),
      onConn: (cb: (c: unknown) => void) => ((conn = cb), () => {}),
      guestConnections: async () => [lent],
      sharingAvailable: async () => true, sharingGet: async () => null, onSharingChanged: () => () => {},
      onGuestChanged: (cb: (l: unknown[]) => void) => ((guestChanged = cb), () => {}),
      chatOpen: vi.fn(), chatClose: vi.fn(async () => {}), chatStatus: async () => 'off', chatCommands: async () => [],
      onChatEvent: () => () => {}, onChatRequest: () => () => {}, onChatStatus: () => () => {}
    })
    render(<App />)
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Bots shared with you' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: "Researcher, runs on Oscar's machine" }))
    await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: 'New conversation' }))
    const input = await screen.findByPlaceholderText('Message Researcher…')
    await userEvent.type(input, 'draft')
    // Whatever the engine does, the conversation stays as it is.
    for (const c of [{ server: 'up', auth: 'signed-in' }, { server: 'down', auth: 'signed-in' }, { server: 'up', auth: 'signed-out' }]) act(() => conn!(c))
    expect(screen.getByPlaceholderText('Message Researcher…')).toBe(input)
    expect(input).toHaveValue('draft')
    // The own pages still ask for the sign-in.
    await userEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    // Where an invite is pasted needs no engine either; the rest of the settings does.
    act(() => setSettingsSection('sharing'))
    await userEvent.click(screen.getByRole('button', { name: "Researcher, runs on Oscar's machine" }))
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(await within(screen.getByRole('main')).findByRole('button', { name: 'Shared with me' })).toBeInTheDocument()
    act(() => setSettingsSection('general'))
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    // Taken off this machine: its tab closes.
    const mark = `remote:${id}:s1`
    act(() => unreadStore().setViewing(mark))
    act(() => unreadStore().setViewing(null))
    expect(localStorage.getItem('nisso.unread.v2')).toContain(mark)
    act(() => guestChanged!([]))
    expect(localStorage.getItem('nisso.unread.v2')).not.toContain(mark)
    act(() => conn!({ server: 'up', auth: 'signed-in' }))
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
  })

  test('signed out: a first invite can be pasted', async () => {
    const { api } = mock()
    Object.assign(api, {
      getConn: async () => ({ server: 'up', auth: 'signed-out' }), guestConnections: async () => [], onGuestChanged: () => () => {},
      sharingAvailable: async () => true, sharingGet: async () => null, onSharingChanged: () => () => {}
    })
    render(<App />)
    await userEvent.click(await screen.findByRole('button', { name: 'Paste an invite' }))
    expect(await screen.findByLabelText('Paste the whole invite you got from the owner.')).toBeInTheDocument()
    // Nothing else is there without the sign-in.
    act(() => setSettingsSection('general'))
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  })

  test('signed out without a lent bot: the sign-in, as before', async () => {
    const { api } = mock()
    Object.assign(api, { getConn: async () => ({ server: 'up', auth: 'signed-out' }) })
    const { container } = render(<App />)
    await screen.findByRole('button', { name: 'Sign in' })
    expect(container.querySelector('.gs-login')).toBeNull()
  })
})

describe('an import from another assistant', () => {
  const running = { status: 'running', waitingFor: null, phase: 'skills', agent: null, done: 1, total: 3, result: null }
  const mockImport = () => {
    let open: (() => void) | undefined
    const { api } = mock()
    Object.assign(api, { importState: vi.fn(async () => running), onImportState: vi.fn(() => () => {}), onOpenImport: vi.fn((cb: () => void) => ((open = cb), () => {})) })
    return () => act(() => open?.())
  }

  test('its line with Stop stands above the page, and the notification opens the result', async () => {
    const open = mockImport()
    render(<App />)
    expect(await screen.findByText('Bringing over skills')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    open()
    expect(await screen.findByRole('dialog', { name: 'What came over?' })).toBeInTheDocument()
  })
})
