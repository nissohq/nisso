import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { InboxScreen } from './InboxScreen'
import type { MobileRoute } from './routes'

vi.mock('../chat/ChatView', () => ({ ChatView: () => <div data-testid="chatview" /> }))

const now = Math.floor(Date.now() / 1000)
const item = (p: Partial<InboxItem> & Pick<InboxItem, 'key' | 'kind'>): InboxItem => ({ title: p.key, who: 'alfa', at: now - 60, ...p })
const items: InboxItem[] = [
  item({ key: 'kanban:main:t1', kind: 'approval', title: 'Report approval', board: 'main', taskId: 't1' }),
  item({ key: 'chat:s1:r1', kind: 'chat-approval', title: 'Chat request', sessionId: 's1', requestId: 'r1', request: { method: 'approval', choices: ['once', 'deny'] } }),
  item({ key: 'kanban:main:t2', kind: 'blocked', title: 'Stuck task', board: 'main', taskId: 't2' }),
  item({ key: 'cron:j1:r1', kind: 'failed', title: 'Failed runs', jobId: 'j1', runId: 'r1' }),
  item({ key: 'cron:j2:r2', kind: 'cron', title: 'Daily summary', jobId: 'j2', runId: 'r2' })
]

function mock(extra: Partial<Record<keyof NissoApi, unknown>> = {}) {
  const api = {
    approve: vi.fn(async () => {}),
    chatRespond: vi.fn(async () => {}),
    inboxSnooze: vi.fn(async () => {}),
    inboxAnswerBlocked: vi.fn(async () => {}),
    markRead: vi.fn(async () => {}),
    stuckTasks: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'Report approval', status: 'review' }, comments: [], attachments: [], events: [] })),
    attachmentDataUrl: vi.fn(async () => ''),
    openExternal: vi.fn(async () => {}),
    inbox: vi.fn(async () => items),
    ...extra
  } as unknown as NissoApi
  window.nisso = api
  return api
}

function ui(its: InboxItem[], route: Extract<MobileRoute, { tab: 'inbox' }>, onRoute = vi.fn()) {
  return <InboxScreen items={its} route={route} onRoute={onRoute} />
}

describe('InboxScreen', () => {
  const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }))

  it("today's summary sits collapsed on top of the activity", async () => {
    mock({})
    render(ui(items, { tab: 'inbox' }))
    expect(screen.queryByRole('heading', { name: "Today's summary" })).toBeNull()
    tab(/^Activity/)
    expect(screen.getByRole('heading', { name: "Today's summary" })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Expand summary' })).toHaveAttribute('aria-expanded', 'false')
    await act(async () => {})
  })

  it('tapping it opens Mai routines and Bots', async () => {
    mock({})
    render(ui(items, { tab: 'inbox' }))
    tab(/^Activity/)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand summary' })))
    expect(screen.getByRole('heading', { name: /^Today's routines/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Bots/ })).toBeInTheDocument()
  })

  it('the phone never calls presence', async () => {
    const presence = vi.fn(async () => null)
    mock({ presence, onPresence: vi.fn(() => () => {}) })
    render(ui(items, { tab: 'inbox' }))
    await act(async () => {})
    expect(presence).not.toHaveBeenCalled()
  })

  it('shows the title and the groups with their counts', () => {
    mock()
    render(ui(items, { tab: 'inbox' }))
    expect(screen.getByRole('heading', { name: 'Needs you', level: 1 })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'For you 4' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Activity 1' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Done today' })).toBeInTheDocument()
    expect(screen.queryByText('Daily summary')).toBeNull()
  })

  it('snoozed items stay reachable under the ones that wait', () => {
    mock()
    const later = item({ key: 'kanban:main:t9', kind: 'blocked', title: 'For tomorrow', board: 'main', taskId: 't9', snoozedUntil: now + 9999 } as never)
    render(ui([later], { tab: 'inbox' }))
    expect(screen.getByText('Nothing to do.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Snoozed 1' })).toBeInTheDocument()
    expect(screen.getByText('For tomorrow')).toBeInTheDocument()
  })

  it('rows read like messages: sender, reason verb and subject', () => {
    mock()
    render(ui(items, { tab: 'inbox' }))
    expect(screen.getAllByText('Waiting for your approval').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Asks you').length).toBeGreaterThan(0)
    tab(/^Activity/)
    expect(screen.getAllByText('Scheduled job').length).toBeGreaterThan(0)
  })

  it('an empty inbox says Nothing needs you.', () => {
    mock()
    render(ui([], { tab: 'inbox' }))
    expect(screen.getByText('Nothing to do.')).toBeInTheDocument()
  })

  it('only a task hand-off can be approved from the list; everything opens', () => {
    mock()
    const onRoute = vi.fn()
    const guest = item({ key: 'kanban:main:g1', kind: 'approval', title: 'From a guest', board: 'main', taskId: 'g1', guest: { id: 'g', name: 'Anna', bot: 'Nim' } } as never)
    render(ui([...items, guest], { tab: 'inbox' }, onRoute))
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Once|^Done$/ })).toBeNull()
    // No Review button: the whole card is one button that opens the item, with nothing nested in it.
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
    const row = screen.getByText('Chat request').closest('button')!
    expect(row).toHaveClass('ir-main')
    expect(row.querySelector('button')).toBeNull()
    fireEvent.click(screen.getByText('Chat request'))
    expect(onRoute).toHaveBeenLastCalledWith({ tab: 'inbox', item: 'chat:s1:r1' })
    // a card that cannot be approved has no empty row of actions
    expect(document.querySelectorAll('.m-card-actions')).toHaveLength(1)
  })

  describe('approving from the list', () => {
    const t = (n: number) => item({ key: `kanban:main:a${n}`, kind: 'approval', title: `Task ${n}`, board: 'main', taskId: `a${n}`, at: now - n })
    const titles = (c: HTMLElement) => [...c.querySelectorAll('.m-cards .ir-subject-text')].map((e) => e.textContent)
    afterEach(() => vi.useRealTimers())

    it('keeps the row in its place, so a second tap approves nothing else; then it goes', async () => {
      vi.useFakeTimers()
      const api = mock()
      const { container, rerender } = render(ui([t(1), t(2), t(3)], { tab: 'inbox' }))
      const before = titles(container)
      const row = screen.getByText('Task 2').closest('li')!
      const button = within(row).getByRole('button', { name: 'Approve' })
      await act(async () => {
        fireEvent.click(button)
        fireEvent.click(button)
      })
      expect(api.approve).toHaveBeenCalledTimes(1)
      expect(api.approve).toHaveBeenCalledWith('kanban:main:a2')
      rerender(ui([t(1), t(3)], { tab: 'inbox' }))
      expect(titles(container)).toEqual(before)
      expect(within(screen.getByText('Task 2').closest('li')!).queryByRole('button', { name: 'Approve' })).toBeNull()
      act(() => void vi.advanceTimersByTime(4000))
      expect(screen.queryByText('Task 2')).toBeNull()
    })

    it('a failed approval says why and can be tried again', async () => {
      mock({ approve: vi.fn(async () => Promise.reject(new Error('No connection'))) })
      render(ui([t(1)], { tab: 'inbox' }))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve' })))
      expect(screen.getByRole('alert')).toHaveTextContent('No connection')
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    })
  })

  it('answered and gone at the same time goes back once', async () => {
    mock()
    const onBack = vi.fn()
    const route = { tab: 'inbox', item: 'cron:j1:r1' } as const
    const view = (its: InboxItem[]) => <InboxScreen items={its} route={route} onRoute={vi.fn()} onBack={onBack} />
    const { rerender } = render(view(items))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Done' })))
    rerender(view(items.filter((i) => i.key !== 'cron:j1:r1')))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('a kanban card with an image attachment shows a thumbnail', async () => {
    const api = mock({
      taskDetail: vi.fn(async () => ({ task: { id: 'img1' }, comments: [], events: [], attachments: [{ id: 7, task_id: 'img1', filename: 'a.txt', content_type: 'text/plain', size: 1 }, { id: 8, task_id: 'img1', filename: 'shot.PNG', content_type: 'image/png', size: 1 }] })),
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,QQ==')
    })
    const its = [item({ key: 'kanban:main:img1', kind: 'approval', title: 'Card with a picture', board: 'main', taskId: 'img1' })]
    const { container } = render(ui(its, { tab: 'inbox' }))
    await waitFor(() => expect(container.querySelector('img.m-card-thumb')).toHaveAttribute('src', 'data:image/png;base64,QQ=='))
    expect(api.attachmentDataUrl).toHaveBeenCalledWith('main', 8)
  })

  it('a card without one shows none and taskDetail is called once across re-renders', async () => {
    const api = mock()
    const its = [item({ key: 'kanban:main:noimg', kind: 'approval', title: 'Card without a picture', board: 'main', taskId: 'noimg' })]
    const { container, rerender } = render(ui(its, { tab: 'inbox' }))
    await waitFor(() => expect(api.taskDetail).toHaveBeenCalledTimes(1))
    await act(async () => {})
    rerender(ui([...its], { tab: 'inbox' }))
    rerender(ui([...its], { tab: 'inbox' }))
    await act(async () => {})
    expect(api.taskDetail).toHaveBeenCalledTimes(1)
    expect(container.querySelector('img.m-card-thumb')).toBeNull()
  })

  it('a row opens the detail', () => {
    mock()
    const onRoute = vi.fn()
    render(ui(items, { tab: 'inbox' }, onRoute))
    tab(/^Activity/)
    fireEvent.click(screen.getByText('Daily summary'))
    expect(onRoute).toHaveBeenLastCalledWith({ tab: 'inbox', item: 'cron:j2:r2' })
  })

  it('detail shows the item and the back button returns to the list', async () => {
    mock()
    const onRoute = vi.fn()
    render(ui(items, { tab: 'inbox', item: 'kanban:main:t1' }, onRoute))
    expect(await screen.findByRole('heading', { name: 'Report approval' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onRoute).toHaveBeenCalledWith({ tab: 'inbox' })
  })

  it('goes back to the list when the open item leaves the inbox', async () => {
    mock()
    const onRoute = vi.fn()
    const route = { tab: 'inbox', item: 'kanban:main:t1' } as const
    const { rerender } = render(ui(items, route, onRoute))
    await screen.findByRole('heading', { name: 'Report approval' })
    expect(onRoute).not.toHaveBeenCalled()
    rerender(ui(items.slice(1), route, onRoute))
    expect(onRoute).toHaveBeenCalledWith({ tab: 'inbox' })
  })

  it('status strip hides when all zero, shows counts otherwise', async () => {
    mock()
    const { container, unmount } = render(ui(items, { tab: 'inbox' }))
    tab(/^Activity/)
    await act(async () => {})
    expect(container.querySelector('.m-strip')).toBeNull()
    unmount()
    mock({
      stuckTasks: vi.fn(async () => [{ board: 'main', id: 'x', title: 'x', assignee: null, status: 'running', kind: 'k', severity: 'warning' }]),
      bots: vi.fn(async () => [{ name: 'a', displayName: 'A', state: 'working' }])
    })
    render(ui(items, { tab: 'inbox' }))
    tab(/^Activity/)
    expect(await screen.findByText('1 stuck')).toBeInTheDocument()
    expect(await screen.findByText('1 bot working')).toBeInTheDocument()
    expect(screen.queryByText(/failed job/)).toBeNull()
  })

  it('a task that a question in the inbox is about does not count as stuck', async () => {
    const stuck = (board: string) => ({ board, id: 't7', title: 'x', assignee: null, status: 'blocked', kind: 'k', severity: 'warning' })
    mock({ stuckTasks: vi.fn(async () => [stuck('main'), stuck('other')]) })
    const ask: InboxItem = { key: 'ask:nim:t7', kind: 'ask', title: 'Q?', who: 'nim', at: 1, ask: { askId: 'a1', question: 'Q?', expectsAnswer: true, profile: 'nim', taskId: 't7', board: 'main' } }
    render(ui([ask], { tab: 'inbox' }))
    tab(/^Activity/)
    expect(await screen.findByText('1 stuck')).toBeInTheDocument()
  })

  it('an unknown item shows "Loading…" until the inbox loads, then "Not found." with a back button', async () => {
    mock()
    const onRoute = vi.fn()
    const route = { tab: 'inbox', item: 'kanban:main:missing' } as const
    const { rerender } = render(<InboxScreen items={[]} loaded={false} route={route} onRoute={onRoute} />)
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    rerender(<InboxScreen items={items} loaded route={route} onRoute={onRoute} />)
    expect(screen.getByText('Not found.')).toBeInTheDocument()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(onRoute).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onRoute).toHaveBeenCalledWith({ tab: 'inbox' })
  })
})

