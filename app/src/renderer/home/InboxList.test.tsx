import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { App } from '../App'
import { InboxList } from './InboxList'
import { messageTime } from '../ui/messageTime'

// Local noon today: "Done today" grouping must not depend on the time of day the suite runs.
const NOW = Math.floor(new Date(new Date().setHours(12, 0, 0, 0)).getTime() / 1000)
const item = (o: Partial<InboxItem>): InboxItem => ({
  key: 'kanban:main:t1', kind: 'approval', title: 'First', who: 'alfa', board: 'main', taskId: 't1', at: NOW - 600, ...o
})

async function setup(items: InboxItem[]) {
  const listeners = new Set<(i: InboxItem[]) => void>()
  const api = {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    inbox: vi.fn(async () => items),
    onInbox: vi.fn((cb: (i: InboxItem[]) => void) => { listeners.add(cb); return () => void listeners.delete(cb) }),
    bots: vi.fn(async () => []),
    recentSessions: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    taskDetail: vi.fn(async (_b: string, id: string) => ({
      task: { id, title: 'First', status: 'review', latest_summary: '**There** is one' }, comments: [], attachments: []
    })),
    attachmentDataUrl: vi.fn(),
    openExternal: vi.fn(),
    approve: vi.fn(async () => {}),
    requestChanges: vi.fn(async () => {}),
    markRead: vi.fn(async () => {}),
    inboxAnswerBlocked: vi.fn(async () => {}),
    inboxSnooze: vi.fn(async () => {}),
    stuckTasks: vi.fn(async () => [])
  } as unknown as NissoApi
  window.nisso = api
  render(<App />)
  // The inbox lives on its own inbox page.
  await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
  return { api, push: (i: InboxItem[]) => act(() => listeners.forEach((cb) => cb(i))) }
}

test('renders inbox header with count and rows longest-waiting first', async () => {
  await setup([item({ key: 'a', title: 'Old', at: NOW - 5000 }), item({ key: 'b', title: 'New', at: NOW - 10 })])
  expect(await screen.findByRole('heading', { name: 'For you 2' })).toBeInTheDocument()
  // Only the inbox rows: the top strip's "New tab" and the sidebar's "New conversation" also match /New/.
  const rows = within(screen.getByRole('main')).getAllByRole('button', { name: /Old|New/ })
  expect(rows.map((r) => within(r).getByText(/^(Old|New)$/).textContent)).toEqual(['Old', 'New'])
  expect(screen.queryByText('Bots now')).toBeNull()
})

test('empty inbox shows "Nothing needs you."', async () => {
  await setup([])
  expect(await screen.findByText('Nothing to do.')).toBeInTheDocument()
})

test('clicking a row shows the item in the detail area on the right (no tab) with its ItemDetail', async () => {
  await setup([item({})])
  await userEvent.click(await screen.findByRole('button', { name: /First/ }))
  const panel = await screen.findByRole('region', { name: 'Item details' })
  expect(await within(panel).findByRole('button', { name: 'Approve' })).toBeInTheDocument()
  expect(screen.queryByRole('tab')).toBeNull()
})

test('item disappears from list (and the detail goes back to the list) when onInbox emits without it', async () => {
  const { push } = await setup([item({})])
  await userEvent.click(await screen.findByRole('button', { name: /First/ }))
  await screen.findByRole('region', { name: 'Item details' })
  push([])
  expect(screen.queryByRole('region', { name: 'Item details' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
  expect(screen.getByText('Nothing to do.')).toBeInTheDocument()
})

test('renders the group headings with counts and no filter chips', async () => {
  await setup([
    item({}),
    item({ key: 'kanban:main:b1', kind: 'blocked', title: 'Blocked', taskId: 'b1' }),
    item({ key: 'kanban:main:b2', kind: 'failed', title: 'Failed', taskId: 'b2' }),
    item({ key: 'cron:j:1', kind: 'cron', title: 'Daily runs', taskId: undefined, who: 'cron', summary: '# Cron Job: x\nAll ok' })
  ])
  expect(await screen.findByRole('heading', { name: 'For you 3' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'For you 3' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Activity 1' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Done today 0' })).toBeInTheDocument()
  expect(screen.getByText('All ok')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Mark all read' })).toBeInTheDocument()
  expect(screen.queryByRole('group', { name: 'Filter' })).toBeNull()
  // Only the to-dos count toward the sidebar badge.
  expect(screen.getByTestId('rail-badge')).toHaveTextContent('3')
})

test('search narrows the list by sender, ignoring case and accents', async () => {
  await setup([
    item({ key: 'a', title: 'Alfa item', who: 'alfa' }),
    item({ key: 'b', title: 'Other', who: 'básil' })
  ])
  await screen.findByText('Alfa item')
  await userEvent.type(screen.getByRole('searchbox', { name: 'Search Needs you' }), 'BASIL')
  expect(screen.getByText('Other')).toBeInTheDocument()
  expect(screen.queryByText('Alfa item')).toBeNull()
  await userEvent.clear(screen.getByRole('searchbox', { name: 'Search Needs you' }))
  await userEvent.type(screen.getByRole('searchbox', { name: 'Search Needs you' }), 'zzz')
  expect(screen.getByText('No matching items.')).toBeInTheDocument()
})

test('a snoozed to-do lives under Snoozed, not For you', async () => {
  await setup([item({}), item({ key: 'kanban:main:s1', taskId: 's1', title: 'Snoozed one', snoozedUntil: 'activity' })])
  expect(await screen.findByRole('heading', { name: 'For you 1' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Snoozed 1' })).toBeInTheDocument()
})

test('Mark all read dismisses every info key', async () => {
  const onDismissAll = vi.fn()
  window.nisso = { botAvatar: vi.fn(async () => null) } as never
  render(
    <InboxList
      items={[
        item({ key: 'i1', kind: 'cron', who: 'cron', taskId: undefined, title: 'I1' }),
        item({ key: 'i2', kind: 'done', title: 'I2' })
      ]}
      selectedKey={null}
      onSelect={() => {}}
      onDismissAll={onDismissAll}
    />
  )
  await userEvent.click(screen.getByRole('button', { name: 'Mark all read' }))
  expect(onDismissAll).toHaveBeenCalledWith(['i1', 'i2'])
})

test('to-do rows have no Hide or Mark as read', async () => {
  await setup([item({}), item({ key: 'kanban:main:b1', kind: 'blocked', title: 'Blocked', taskId: 'b1' }), item({ key: 'kanban:main:b2', kind: 'failed', title: 'Failed', taskId: 'b2' })])
  await screen.findByText('First')
  expect(screen.queryByRole('button', { name: /Hide|Mark as read/ })).toBeNull()
})

test('a closed item shows Closed without an answer under Done today', async () => {
  await setup([item({ key: 'kanban:main:c1', kind: 'blocked', title: 'Closed', taskId: 'c1', closed: { at: NOW, reason: 'no-answer' } })])
  expect(await screen.findByRole('heading', { name: 'Done today 1' })).toBeInTheDocument()
  expect(screen.getByText('Closed without an answer')).toBeInTheDocument()
})

test('a to-do row shows when it first arrived, mail style; an info row its latest update', async () => {
  // An info row is only listed on its own day: "5 minutes ago" must not be yesterday.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 9, 15, 0) })
  onTestFinished(() => void vi.useRealTimers())
  const first = Math.floor(Date.now() / 1000) - 2 * 86400 - 60
  const recent = Math.floor(Date.now() / 1000) - 5 * 60
  await setup([
    item({ firstAt: first, at: recent }),
    item({ key: 'cron:j:1', kind: 'cron', who: 'cron', taskId: undefined, title: 'Daily', at: recent, firstAt: first })
  ])
  const todo = await screen.findByRole('button', { name: /First/ })
  expect(within(todo).getByText(messageTime(first))).toBeInTheDocument()
  expect(within(screen.getByRole('button', { name: /Daily/ })).getByText('5 min ago')).toBeInTheDocument()
  expect(within(todo).queryByText(/waiting for|waiting since|arrived/)).toBeNull()
})

test('a blocked item shows what the bot is waiting for and sends the reply', async () => {
  const { api } = await setup([item({ key: 'kanban:main:b1', kind: 'blocked', blockKind: 'capability', title: 'Blocked', taskId: 'b1' })])
  ;(api.taskDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
    task: { id: 'b1', title: 'Blocked', status: 'blocked' },
    comments: [],
    attachments: [],
    events: [{ kind: 'blocked', payload: { reason: 'I need the prod Supabase key.' } }]
  })
  await userEvent.click((await screen.findByRole('button', { name: /Blocked/ })))
  expect(await screen.findByText('I need the prod Supabase key.')).toBeInTheDocument()
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply and continue' }), 'Here it is: ...')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith('kanban:main:b1', 'Here it is: ...'))
})

test('an item with a reply shows the New reply chip', async () => {
  await setup([item({ reply: { previous: 'Yes', at: NOW - 900 } }), item({ key: 'kanban:main:t2', taskId: 't2', title: 'Second' })])
  expect(await screen.findAllByText('New reply')).toHaveLength(1)
})
