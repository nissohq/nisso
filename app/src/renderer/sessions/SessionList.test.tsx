import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { project, projectsApi } from '../projects/testApi'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { previewLine, rowTime, SessionList } from './SessionList'

const row = (id: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  id, title: `Title ${id}`, preview: null, lastActive: 1_700_000_000, source: 'desktop', profile: 'default', ...extra
})

function mount(sessions: ReturnType<typeof vi.fn>, props: Partial<Parameters<typeof SessionList>[0]> = {}, extra: object = {}) {
  const emitters = new Set<(e: { storedId: string; type: string; payload: unknown }) => void>()
  window.nisso = {
    sessions,
    sessionUpdate: vi.fn(async () => {}),
    sessionDelete: vi.fn(async () => {}),
    onChatEvent: vi.fn((cb) => { emitters.add(cb); return () => void emitters.delete(cb) }),
    ...extra
  } as unknown as NissoApi
  const onSelect = vi.fn()
  const onNew = vi.fn()
  const view = render(<SessionList selectedId={null} onSelect={onSelect} onNew={onNew} {...props} />)
  return { onSelect, onNew, emit: (storedId: string, type: string) => act(() => emitters.forEach((cb) => cb({ storedId, type, payload: {} }))), ...view }
}

test('lists sessions with fallback title from preview', async () => {
  mount(vi.fn(async () => [
    row('a'),
    row('b', { title: null, preview: 'x'.repeat(80) }),
    row('c', { title: '', preview: null, source: 'cli' }),
    row('d', { source: 'telegram' }),
    row('e', { source: 'tui' })
  ]))
  expect(await screen.findByText('Title a')).toBeInTheDocument()
  expect(screen.getByText('x'.repeat(60))).toBeInTheDocument()
  expect(screen.getByText('Untitled conversation')).toBeInTheDocument()
  expect(screen.getByLabelText('CLI')).toBeInTheDocument()
  expect(screen.getByLabelText('Telegram')).toBeInTheDocument()
  expect(screen.queryByText('desktop')).toBeNull()
  expect(screen.getByText('Title e')).toBeInTheDocument()
  expect(screen.queryByText('tui')).toBeNull()
  expect(screen.getByLabelText('TUI')).toBeInTheDocument()
})

test('search debounces and calls sessions with q', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const sessions = vi.fn(async () => [row('a')])
    mount(sessions)
    await screen.findByText('Title a')
    expect(sessions).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByPlaceholderText('Search sessions…'), { target: { value: 'report' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(sessions).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    expect(sessions).toHaveBeenLastCalledWith({ q: 'report', offset: 0 })
  } finally {
    vi.useRealTimers()
  }
})

test('click selects, New conversation calls onNew, selected row is marked', async () => {
  const m = mount(vi.fn(async () => [row('a'), row('b', { profile: 'nim' })]), { selectedId: 'a' })
  await screen.findByText('Title a')
  expect(screen.getByRole('button', { name: /Title a/ })).toHaveAttribute('aria-current', 'true')
  await userEvent.click(screen.getByRole('button', { name: /Title b/ }))
  expect(m.onSelect).toHaveBeenCalledWith('b', 'nim', expect.objectContaining({ id: 'b' }))
  await userEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  expect(m.onNew).toHaveBeenCalled()
})

test('loads the next page near the bottom', async () => {
  const page1 = Array.from({ length: 50 }, (_, i) => row(`p${i}`))
  const sessions = vi.fn(async (q: { offset?: number }) => (q.offset ? [row('last')] : page1))
  mount(sessions)
  await screen.findByText('Title p0')
  const list = screen.getByTestId('session-scroll')
  Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true })
  Object.defineProperty(list, 'clientHeight', { value: 500, configurable: true })
  list.scrollTop = 450
  fireEvent.scroll(list)
  expect(await screen.findByText('Title last')).toBeInTheDocument()
  expect(sessions).toHaveBeenLastCalledWith({ offset: 50 })
})

test('error and empty states', async () => {
  const { unmount } = mount(vi.fn(async () => { throw new Error('x') }))
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  unmount()
  mount(vi.fn(async () => []))
  expect(await screen.findByText('No conversations yet.')).toBeInTheDocument()
})

test('refetches on reloadToken and on session.title of the selected session', async () => {
  const sessions = vi.fn(async () => [row('a')])
  const m = mount(sessions, { selectedId: 'a', reloadToken: 0 })
  await screen.findByText('Title a')
  expect(sessions).toHaveBeenCalledTimes(1)
  m.emit('other', 'session.title')
  m.emit('a', 'message.delta')
  expect(sessions).toHaveBeenCalledTimes(1)
  m.emit('a', 'session.title')
  expect(sessions).toHaveBeenCalledTimes(2)
  m.rerender(<SessionList selectedId="a" onSelect={m.onSelect} onNew={m.onNew} reloadToken={1} />)
  expect(sessions).toHaveBeenCalledTimes(3)
})

test('refetches every 60 s', async () => {
  vi.useFakeTimers()
  try {
    const sessions = vi.fn(async () => [row('a')])
    mount(sessions)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(sessions).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(sessions).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test('open in new column calls paneHost.open with a chat tab', async () => {
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const sessions = vi.fn(async () => [row('a', { profile: 'nim' }), row('b')])
  window.nisso = { sessions, onChatEvent: vi.fn(() => () => {}) } as unknown as NissoApi
  const onSelect = vi.fn()
  render(
    <PaneHostProvider value={host}>
      <SessionList selectedId={null} onSelect={onSelect} />
    </PaneHostProvider>
  )
  await screen.findByText('Title a')
  await userEvent.click(screen.getAllByRole('button', { name: 'Open in new tab' })[0])
  expect(host.open).toHaveBeenCalledWith({ kind: 'chat', title: 'Title a', sessionId: 'a', profile: 'nim' })
  expect(onSelect).not.toHaveBeenCalled()
})

test('no pane button without a pane host', async () => {
  mount(vi.fn(async () => [row('a')]))
  await screen.findByText('Title a')
  expect(screen.queryByLabelText('Open in new tab')).toBeNull()
})

const NOW = new Date(2026, 10, 24, 15, 0, 0) // local 2026-11-24 15:00
const ts = (daysAgo: number, h = 12) => new Date(2026, 10, 24 - daysAgo, h, 0, 0).getTime() / 1000

describe('date groups and source logos', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test('groups sessions into Today / Yesterday / Past week / Older by last_active', async () => {
    mount(vi.fn(async () => [
      row('today', { lastActive: ts(0, 9) }),
      row('yest', { lastActive: ts(1, 23) }),
      row('week', { lastActive: ts(4) }),
      row('old', { lastActive: ts(20) }),
      row('today2', { lastActive: ts(0, 1) })
    ]))
    await screen.findByText('Title today')
    const heads = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(heads).toEqual(['Today', 'Yesterday', 'Past week', 'Older'])
    const within = (label: string) => Array.from(screen.getByRole('region', { name: label }).querySelectorAll('.sess-title')).map((e) => e.textContent)
    expect(within('Today')).toEqual(['Title today', 'Title today2'])
    expect(within('Yesterday')).toEqual(['Title yest'])
    expect(within('Past week')).toEqual(['Title week'])
    expect(within('Older')).toEqual(['Title old'])
  })

  test('empty groups are not shown', async () => {
    mount(vi.fn(async () => [row('a', { lastActive: ts(0) }), row('b', { lastActive: ts(30) })]))
    await screen.findByText('Title a')
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Today', 'Older'])
    expect(screen.queryByText('Yesterday')).toBeNull()
    expect(screen.queryByText('Past week')).toBeNull()
  })

  test('source renders as a logo/icon, not a text tag', async () => {
    mount(vi.fn(async () => [
      row('t', { source: 'telegram', lastActive: ts(0) }),
      row('c', { source: 'cli', lastActive: ts(0) }),
      row('s', { source: 'Slack', lastActive: ts(0) }),
      row('x', { source: 'weird', lastActive: ts(0) })
    ]))
    await screen.findByText('Title t')
    for (const name of ['Telegram', 'CLI', 'Slack', 'weird']) {
      const icon = screen.getByLabelText(name)
      expect(icon.tagName.toLowerCase()).toBe('svg')
    }
    expect(screen.queryByText('Telegram')).toBeNull()
    expect(screen.queryByText('CLI')).toBeNull()
    expect(document.querySelector('.sess-tag')).toBeNull()
  })

  test('clicking a row still opens its tab (grouping doesn\'t break selection)', async () => {
    const m = mount(vi.fn(async () => [row('a', { lastActive: ts(0) }), row('b', { lastActive: ts(2), profile: 'nim' })]))
    await screen.findByText('Title b')
    await userEvent.click(screen.getByRole('button', { name: /Title b/ }))
    expect(m.onSelect).toHaveBeenCalledWith('b', 'nim', expect.objectContaining({ id: 'b' }))
  })
})


describe('organized sidebar', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('pinned rows go on top under Pinned', async () => {
    mount(vi.fn(async () => [row('a'), row('b', { pinned: true })]), { organize: true })
    const pinned = await screen.findByRole('region', { name: 'Pinned' })
    expect(pinned).toHaveTextContent('Title b')
    expect(pinned).not.toHaveTextContent('Title a')
  })

  test('right-click: pin, rename and delete (asks again) call the API', async () => {
    const onRenamed = vi.fn()
    const onDeleted = vi.fn()
    let title = 'Title a'
    mount(vi.fn(async () => [row('a', { title })]), { organize: true, onRenamed, onDeleted })
    vi.mocked(window.nisso.sessionUpdate).mockImplementation(async (_id, _p, patch) => {
      if (patch.title) title = patch.title
    })
    const user = userEvent.setup()
    fireEvent.contextMenu(await screen.findByText('Title a'))
    await user.click(screen.getByRole('menuitem', { name: 'Pin to top' }))
    expect(window.nisso.sessionUpdate).toHaveBeenCalledWith('a', 'default', { pinned: true })

    fireEvent.contextMenu(screen.getByText('Title a'))
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'New title' })
    await user.clear(input)
    await user.type(input, 'Report{Enter}')
    expect(window.nisso.sessionUpdate).toHaveBeenCalledWith('a', 'default', { title: 'Report' })
    expect(onRenamed).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'Report')
    expect(screen.getByText('Report')).toBeInTheDocument()

    fireEvent.contextMenu(screen.getByText('Report'))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(window.nisso.sessionDelete).not.toHaveBeenCalled()
    await user.click(screen.getByRole('menuitem', { name: /^Delete .*\?/ }))
    expect(window.nisso.sessionDelete).toHaveBeenCalledWith('a', 'default')
    await act(async () => {})
    expect(onDeleted).toHaveBeenCalled()
    expect(screen.queryByText('Report')).toBeNull()
  })
})

describe('projects', () => {
  const withProjects = (props: Partial<Parameters<typeof SessionList>[0]> = {}) => {
    const { api } = projectsApi({ projects: [project('p_1', 'Webshop')], sessions: { 'neo/old': 'p_1' } })
    const rows = vi.fn(async () => [row('a', { profile: 'neo', lineage: ['old', 'a'] }), row('b', { profile: 'neo' })])
    mount(rows, props, api)
    return api
  }

  test.each([['the full list', { organize: true }], ["the bot's page", { variant: 'bot' as const }]])('%s has them in the menu, and no folders', async (_name, props) => {
    const api = withProjects(props)
    const user = userEvent.setup()
    fireEvent.contextMenu(await screen.findByText('Title a'))
    expect(await screen.findByRole('menuitemradio', { name: 'Webshop' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText(/folder/i)).toBeNull()
    await user.click(screen.getByRole('menuitem', { name: 'Remove from project' }))
    expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/a' }, null)
  })

  test('a row can be dragged only while projects are on', async () => {
    const off = projectsApi({ enabled: false })
    mount(vi.fn(async () => [row('a')]), { organize: true }, off.api)
    const button = await screen.findByRole('button', { name: /Title a/ })
    await act(async () => {})
    expect(button).not.toHaveAttribute('draggable', 'true')
    await off.push({ enabled: true })
    expect(button).toHaveAttribute('draggable', 'true')
  })

  test.each([['automatic runs', { automatic: true, detailed: true }], ['the phone list', { detailed: true }]])('%s do not', async (_name, props) => {
    withProjects(props)
    fireEvent.contextMenu(await screen.findByText('Title a'))
    await act(async () => {})
    expect(screen.queryByText('Move to project')).toBeNull()
    expect(screen.getByRole('button', { name: /Title a/ })).not.toHaveAttribute('draggable', 'true')
  })
})

describe('detailed rows (phone list)', () => {
  const now = new Date(2026, 10, 29, 14, 0).getTime()
  const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime() / 1000
  it('rowTime shows clock today, "Yesterday", weekday, then a date', () => {
    expect(rowTime(at(29, 9, 5), now)).toMatch(/^0?9:05\sAM$/)
    expect(rowTime(at(28, 23), now)).toBe('yesterday')
    expect(rowTime(at(25, 10), now)).toBe('Wednesday')
    expect(rowTime(at(1, 10), now)).toBe('Nov 1')
    expect(rowTime(null, now)).toBe('')
  })
  it('previewLine stays empty when the title is made from the preview', () => {
    expect(previewLine({ title: null, preview: 'hello' })).toBe('')
    expect(previewLine({ title: 'Address', preview: ' one\n two' })).toBe('one two')
  })
})
