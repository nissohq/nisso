import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { project, projectsApi, proposal, settle } from '../projects/testApi'
import { PaneHostProvider } from '../shell/PaneHost'
import { useState } from 'react'
import { InboxPage } from './InboxPage'

vi.mock('../chat/ChatView', () => ({ ChatView: () => <div data-testid="chatview" /> }))

const item = (o: Partial<InboxItem>): InboxItem => ({
  key: 'kanban:main:t1', kind: 'approval', title: 'First', who: 'alfa', board: 'main', taskId: 't1', at: 100, ...o
})

test('shows the inbox list and opens the detail panel on click', async () => {
  window.nisso = { bots: vi.fn(async () => []) } as unknown as NissoApi
  const onSelect = vi.fn()
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const items = [item({}), item({ key: 'kanban:main:t2', title: 'Second', taskId: 't2' })]
  render(<PaneHostProvider value={host}><InboxPage items={items} selectedKey={null} onSelect={onSelect} /></PaneHostProvider>)
  await userEvent.click(screen.getByRole('button', { name: /Second/ }))
  expect(onSelect).toHaveBeenCalledWith('kanban:main:t2')
})

test('while discussed, a resolved item keeps its snapshot (with the discussion) until another item is picked', async () => {
  window.nisso = {
    bots: vi.fn(async () => []),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'First', status: 'blocked' }, comments: [], attachments: [], events: [] })),
    inboxDiscussion: vi.fn(async () => ({ storedId: 'd1', profile: 'alfa' }))
  } as unknown as NissoApi
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const blocked = item({ kind: 'blocked', blockKind: 'capability' })
  const other = item({ key: 'kanban:main:t2', title: 'Second', taskId: 't2' })
  const view = (items: InboxItem[], key: string | null) => (
    <PaneHostProvider value={host}><InboxPage items={items} selectedKey={key} onSelect={() => {}} /></PaneHostProvider>
  )
  const { rerender } = render(view([blocked, other], blocked.key))
  await userEvent.click(await screen.findByRole('button', { name: 'Discuss' }))
  const chat = await screen.findByTestId('chatview')
  // The bot unblocks the task: the item leaves the inbox, the detail and its discussion stay.
  rerender(view([other], blocked.key))
  expect(screen.getByTestId('chatview')).toBe(chat)
  expect(screen.getByText('Closed')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Send and continue' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull()
  // Picking another item drops the snapshot.
  rerender(view([other], other.key))
  expect(screen.queryByTestId('chatview')).toBeNull()
  rerender(view([other], blocked.key))
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
})

test('a question stays open with its conversation after the bot recorded the decision', async () => {
  window.nisso = {
    bots: vi.fn(async () => []),
    inboxTalk: vi.fn(async () => ({ storedId: 's1', profile: 'default' }))
  } as unknown as NissoApi
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const ask = item({ key: 'ask:alfa:t1', kind: 'ask', title: 'Q?', ask: { askId: 'a', question: 'Q?', expectsAnswer: true, profile: 'alfa', taskId: 't1', options: [{ label: 'Yes' }] }, board: undefined, taskId: undefined })
  const view = (items: InboxItem[]) => (
    <PaneHostProvider value={host}><InboxPage items={items} selectedKey={ask.key} onSelect={() => {}} /></PaneHostProvider>
  )
  const { rerender } = render(view([ask]))
  const chat = await screen.findByTestId('chatview')
  rerender(view([{ ...ask, closed: { at: 200, reason: 'answered' } }]))
  expect(screen.getByTestId('chatview')).toBe(chat)
  expect(screen.getByText('You answered')).toBeInTheDocument()
  rerender(view([]))
  expect(screen.getByTestId('chatview')).toBe(chat)
  expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull()
})

test('a question that leaves the list while the owner types stays, with the words', async () => {
  window.nisso = { bots: vi.fn(async () => []), taskDetail: vi.fn(async () => { throw new Error('x') }), inboxTalk: vi.fn(async () => null) } as unknown as NissoApi
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const q = item({ kind: 'blocked', question: true })
  const view = (items: InboxItem[]) => (
    <PaneHostProvider value={host}><InboxPage items={items} selectedKey={q.key} onSelect={() => {}} /></PaneHostProvider>
  )
  const { rerender } = render(view([q]))
  await userEvent.type(await screen.findByRole('textbox'), 'Half a though')
  rerender(view([]))
  expect(screen.getByText('Half a though')).toBeInTheDocument()
  expect(screen.getByText('Not sent:')).toBeInTheDocument()
})

test('without an open discussion a resolved item goes back to the list', async () => {
  window.nisso = {
    bots: vi.fn(async () => []),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'First', status: 'review' }, comments: [], attachments: [], events: [] }))
  } as unknown as NissoApi
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const a = item({})
  const view = (items: InboxItem[]) => (
    <PaneHostProvider value={host}><InboxPage items={items} selectedKey={a.key} onSelect={() => {}} /></PaneHostProvider>
  )
  const { rerender } = render(view([a]))
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument()
  rerender(view([]))
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
})

function Harness({ items, start = null, onItems }: { items: InboxItem[]; start?: string | null; onItems?: never }) {
  const [key, setKey] = useState<string | null>(start)
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  return <PaneHostProvider value={host}><InboxPage items={items} selectedKey={key} onSelect={setKey} /></PaneHostProvider>
}
const three = [
  item({ kind: 'blocked', blockKind: 'capability', key: 'kanban:main:t1', title: 'First', taskId: 't1', at: 300 }),
  item({ kind: 'blocked', blockKind: 'capability', key: 'kanban:main:t2', title: 'Second', taskId: 't2', at: 200 }),
  item({ kind: 'blocked', blockKind: 'capability', key: 'kanban:main:t3', title: 'Third', taskId: 't3', at: 100 })
]
const detailApi = (extra: Record<string, unknown> = {}) => {
  window.nisso = {
    bots: vi.fn(async () => []),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'First', status: 'blocked' }, comments: [], attachments: [], events: [] })),
    inboxAnswerBlocked: vi.fn(async () => {}),
    ...extra
  } as unknown as NissoApi
}

test('a click replaces the list with the item; inbox goes back; paging shows i / n', async () => {
  detailApi()
  render(<Harness items={three} />)
  await userEvent.click(screen.getByRole('button', { name: /Second/ }))
  expect(await screen.findByRole('region', { name: 'Item details' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Needs you' })).toBeNull()
  expect(screen.getByText('2 / 3')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  expect(screen.getByText('3 / 3')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Previous' }))
  expect(screen.getByText('2 / 3')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Needs you/ }))
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
})

test('Esc goes back to the list, but not while typing in a textarea', async () => {
  detailApi()
  render(<Harness items={three} start="kanban:main:t1" />)
  const box = await screen.findByRole('textbox')
  box.focus()
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(screen.queryByRole('heading', { name: 'Needs you' })).toBeNull()
  ;(box as HTMLElement).blur()
  fireEvent.keyDown(document.body, { key: 'Escape' })
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
})

test('answering the last item returns to the list with a Sent status', async () => {
  detailApi()
  const one = [three[0]]
  render(<Harness items={one} start="kanban:main:t1" />)
  await userEvent.type(await screen.findByRole('textbox'), 'Blue')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  expect(await screen.findByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Sent')
})

test('answering an item moves on to the next one', async () => {
  detailApi()
  render(<Harness items={three} />)
  // The longest-waiting item (Third) comes first in the list order.
  await userEvent.click(screen.getByRole('button', { name: /Third/ }))
  await userEvent.type(await screen.findByRole('textbox'), 'Blue')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  expect(await screen.findByText('2 / 3')).toBeInTheDocument()
})

test('a selectedKey that is no longer in the inbox shows the list without error', () => {
  detailApi()
  render(<Harness items={three} start="kanban:main:gone" />)
  expect(screen.getByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
})

test('opened directly (the list never rendered) it still pages and advances to the next to-do', async () => {
  detailApi()
  render(<Harness items={three} start="kanban:main:t2" />)
  expect(await screen.findByText('2 / 3')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  await userEvent.type(await screen.findByRole('textbox'), 'Blue')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  // moved on (to the next to-do) and confirmed it in the header
  expect(await screen.findByRole('status')).toHaveTextContent('Sent')
  expect(screen.queryByRole('heading', { name: 'Needs you' })).toBeNull()
})

test('after the last to-do it returns to the list, not to an info item', async () => {
  detailApi()
  const info = item({ key: 'cron:j:r', kind: 'cron', who: 'cron', taskId: undefined, title: 'Daily', at: Math.floor(Date.now() / 1000) })
  render(<Harness items={[three[0], info]} start="kanban:main:t1" />)
  await userEvent.type(await screen.findByRole('textbox'), 'Blue')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  expect(await screen.findByRole('heading', { name: 'Needs you' })).toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Sent')
})

test('the header menu holds the only "Close without answering" and closing advances like a send', async () => {
  detailApi({ inboxCloseNoAnswer: vi.fn(async () => {}) })
  render(<Harness items={three} start="kanban:main:t3" />)
  await screen.findByRole('textbox')
  expect(screen.queryByRole('button', { name: 'Close without answering' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'More' }))
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes, close it' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Closed')
  expect(screen.queryByRole('heading', { name: 'Needs you' })).toBeNull()
})

test('the header menu closes the question it was asked about, and asks again when another one comes', async () => {
  const inboxCloseNoAnswer = vi.fn(async () => {})
  detailApi({ inboxCloseNoAnswer, inboxTalk: vi.fn(async () => null) })
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const view = (askId: string) => {
    const ask = item({ key: 'ask:alfa:alfa', kind: 'ask', taskId: undefined, board: undefined, ask: { askId, question: `${askId}?`, expectsAnswer: true, profile: 'alfa' } })
    return <PaneHostProvider value={host}><InboxPage items={[ask]} selectedKey={ask.key} onSelect={() => {}} /></PaneHostProvider>
  }
  const { rerender } = render(view('a1'))
  await userEvent.click(await screen.findByRole('button', { name: 'More' }))
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  rerender(view('a2'))
  expect(screen.queryByRole('button', { name: 'Yes, close it' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes, close it' }))
  expect(inboxCloseNoAnswer).toHaveBeenCalledExactlyOnceWith('ask:alfa:alfa', 'a2')
})

test('Esc with focus inside the ⋯ menu does not leave the item', async () => {
  detailApi()
  render(<Harness items={three} start="kanban:main:t1" />)
  await screen.findByRole('textbox')
  await userEvent.click(screen.getByRole('button', { name: 'More' }))
  const inMenu = screen.getByRole('group', { name: 'More' }).querySelector('button') as HTMLElement
  inMenu.focus()
  fireEvent.keyDown(inMenu, { key: 'Escape' })
  expect(screen.queryByRole('heading', { name: 'Needs you' })).toBeNull()
  expect(screen.queryByRole('group', { name: 'More' })).toBeNull()
})

test('paging counts to-dos for a to-do and Activity for an info item', async () => {
  detailApi()
  const info = [
    item({ kind: 'done', key: 'kanban:main:d1', title: 'Done one', taskId: 'd1', at: Math.floor(Date.now() / 1000) - 10 }),
    item({ kind: 'done', key: 'kanban:main:d2', title: 'Done two', taskId: 'd2', at: Math.floor(Date.now() / 1000) - 20 })
  ]
  const { unmount } = render(<Harness items={[...three, ...info]} start="kanban:main:t2" />)
  expect(await screen.findByText('2 / 3')).toBeInTheDocument()
  unmount()
  render(<Harness items={[...three, ...info]} start="kanban:main:d2" />)
  expect(await screen.findByText('2 / 2')).toBeInTheDocument()
})

test('keyboard on the list: j / k move the cursor, Enter opens the row', async () => {
  detailApi()
  render(<Harness items={three} />)
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'k' })
  fireEvent.keyDown(document.body, { key: 'j' })
  // Third waits longest, so the order is Third, Second, First: the cursor is on Second.
  expect(document.querySelector('.ir-focused')).toHaveTextContent('Second')
  fireEvent.keyDown(document.body, { key: 'Enter' })
  expect(await screen.findByText('2 / 3')).toBeInTheDocument()
})

test('keyboard in the item: j / k page, keys typed into the answer box are left alone', async () => {
  detailApi()
  render(<Harness items={three} start="kanban:main:t2" />)
  expect(await screen.findByText('2 / 3')).toBeInTheDocument()
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(screen.getByText('3 / 3')).toBeInTheDocument()
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(screen.getByText('2 / 3')).toBeInTheDocument()
  const box = await screen.findByRole('textbox')
  box.focus()
  fireEvent.keyDown(box, { key: 'j' })
  expect(screen.getByText('2 / 3')).toBeInTheDocument()
})

test('e marks an open info item done and moves on; it does nothing on a to-do', async () => {
  const markRead = vi.fn(async () => {})
  detailApi({ markRead })
  const now = Math.floor(Date.now() / 1000)
  const info = [
    item({ kind: 'done', key: 'kanban:main:d1', title: 'Done one', taskId: 'd1', at: now - 10 }),
    item({ kind: 'done', key: 'kanban:main:d2', title: 'Done two', taskId: 'd2', at: now - 20 })
  ]
  render(<Harness items={[...three, ...info]} start="kanban:main:d1" />)
  expect(await screen.findByText('1 / 2')).toBeInTheDocument()
  fireEvent.keyDown(document.body, { key: 'e' })
  expect(markRead).toHaveBeenCalledWith('kanban:main:d1')
  expect(await screen.findByText('2 / 2')).toBeInTheDocument()
  markRead.mockClear()
  fireEvent.keyDown(document.body, { key: 'k' })
  fireEvent.keyDown(document.body, { key: 'Escape' })
  await userEvent.click(screen.getByRole('button', { name: /Second/ }))
  await screen.findByText('2 / 3')
  fireEvent.keyDown(document.body, { key: 'e' })
  expect(markRead).not.toHaveBeenCalled()
})

test("after an answer, a double click does not allow the guest's request that opens in its place", async () => {
  const chatRespond = vi.fn(async () => {})
  detailApi({ chatRespond })
  const ask = (id: string, guest?: InboxItem['guest'], at = 1) => item({ kind: 'chat-approval', key: `chat:${id}`, board: undefined, taskId: undefined, sessionId: id, requestId: id, at, request: { method: 'approval', choices: ['once', 'deny'] }, guest })
  render(<Harness items={[ask('own', undefined, 100), ask('guest', { name: 'Anna', bot: 'Nim' }, 200)]} start="chat:own" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Once' }))
  const yes = await screen.findByRole('button', { name: 'Allow this once' })
  await userEvent.click(yes)
  expect(chatRespond).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(yes).toBeEnabled(), { timeout: 3000 })
  await userEvent.click(yes)
  expect(chatRespond).toHaveBeenLastCalledWith('guest', { choice: 'once' })
})

test('the chosen background pattern is behind the list and behind an open item', () => {
  window.nisso = { bots: vi.fn(async () => []), taskDetail: vi.fn(() => new Promise(() => {})) } as unknown as NissoApi
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const view = (key: string | null) => <PaneHostProvider value={host}><InboxPage items={[item({})]} selectedKey={key} onSelect={() => {}} /></PaneHostProvider>
  const { container, rerender } = render(view(null))
  expect(container.querySelector('.bgp')).toHaveAttribute('data-pattern', 'rings')
  rerender(view('kanban:main:t1'))
  expect(container.querySelector('.bgp')).toBeInTheDocument()
})

describe('projects', () => {
  const mountPage = (items: InboxItem[], init: Parameters<typeof projectsApi>[0], selected: string | null = null) => {
    const m = projectsApi(init)
    window.nisso = { ...m.api, bots: vi.fn(async () => [{ name: 'scout', displayName: 'Scout' }]), botAvatar: vi.fn(async () => null), taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'First', status: 'review' }, comments: [], attachments: [], events: [] })) } as unknown as NissoApi
    const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
    const Page = () => {
      const [key, setKey] = useState<string | null>(selected)
      return <PaneHostProvider value={host}><InboxPage items={items} selectedKey={key} onSelect={setKey} /></PaneHostProvider>
    }
    return { ...m, ...render(<Page />) }
  }
  const asks = proposal('pp_1', 'Wholesale partners', { profile: 'scout', description: '[Press](https://a.example) this' })
  const proposed = item({ key: 'project:pp_1', kind: 'project', title: 'New project: Wholesale partners', titleKey: 'inbox.projectProposal', titleParams: { name: 'Wholesale partners' }, who: 'scout', board: undefined, taskId: undefined, summary: asks.description, proposal: 'pp_1' })
  const all = [
    item({ key: 'kanban:shop:t1', title: 'On the board', board: 'shop' }),
    item({ key: 'kanban:shop:t2', title: 'Taken out', board: 'shop', taskId: 't2' }),
    item({ key: 'chat:1', kind: 'chat-approval', title: 'In the chat', who: 'neo', board: undefined, taskId: undefined, sessionId: 's1' }),
    item({ key: 'cron:1', kind: 'cron', title: 'A job', who: 'cron', board: undefined, taskId: undefined, jobId: 'j1', cronProfile: 'neo', at: Math.floor(Date.now() / 1000) }),
    proposed
  ]
  const state = { projects: [project('p_1', 'Webshop', { board: 'shop' }), project('p_2', 'Office')], proposals: [asks], tasks: { 'shop/t2': null }, sessions: { 'neo/s1': 'p_2' }, jobs: { 'neo/j1': 'p_2' } }
  const row = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)

  test('an item shows its project, and the list can be narrowed to one', async () => {
    mountPage(all, state)
    const filter = await screen.findByRole('button', { name: 'Project: All projects' })
    const tags = () => Object.fromEntries(all.map((i) => [i.key, row(i.key)?.querySelector('.pj-tag')?.textContent ?? null]))
    expect(tags()).toEqual({ 'kanban:shop:t1': 'Webshop', 'kanban:shop:t2': null, 'chat:1': 'Office', 'cron:1': 'Office', 'project:pp_1': null })
    await userEvent.click(filter)
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Office' }))
    expect(all.filter((i) => row(i.key)).map((i) => i.key)).toEqual(['chat:1', 'cron:1'])
    await userEvent.click(screen.getByRole('button', { name: 'Project: Office' }))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'No project' }))
    expect(all.filter((i) => row(i.key)).map((i) => i.key)).toEqual(['kanban:shop:t2', 'project:pp_1'])
    // Opening an item and coming back keeps it.
    await userEvent.click(within(row('project:pp_1')!).getByRole('button', { name: /Wholesale/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Needs you' }))
    await userEvent.click(screen.getByRole('button', { name: 'Project: No project' }))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'All projects' }))
    expect(all.filter((i) => row(i.key))).toHaveLength(5)
  })

  test('a project with nothing to show says so, and not that all is done', async () => {
    mountPage(all.filter((i) => i.key !== 'kanban:shop:t1'), { ...state, tasks: { 'shop/t2': null } })
    await userEvent.click(await screen.findByRole('button', { name: 'Project: All projects' }))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Webshop' }))
    expect(screen.getByText('No matching items.')).toBeInTheDocument()
    expect(screen.queryByText('Nothing to do.')).toBeNull()
  })

  test('a proposal opens the same card, and only it decides', async () => {
    const { api } = mountPage([proposed], state, 'project:pp_1')
    const card = within(await screen.findByRole('group', { name: 'Wholesale partners' }))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getAllByText(/\[Press\]/)).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /Create|Edit|Reject|Approve/ })).toHaveLength(3)
    settle()
    await userEvent.click(card.getByRole('button', { name: 'Create' }))
    expect(api.projectDecide).toHaveBeenCalledWith('pp_1', { create: true })
  })

  test('no filter and no tag while the feature is off', async () => {
    mountPage(all, { enabled: false })
    await waitFor(() => expect(row('chat:1')).not.toBeNull())
    expect(screen.queryByRole('button', { name: /^Project/ })).toBeNull()
    expect(document.querySelector('.pj-tag')).toBeNull()
  })
})

test('an item of the VPS is in the list with its machine, cannot be put off here, and paging does not go to it', async () => {
  window.nisso = { bots: vi.fn(async () => []), taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'First', status: 'blocked' }, comments: [], attachments: [], events: [] })), othersInbox: vi.fn(async () => [{ id: 'v', kind: 'vps', items: [], names: {} }]) } as unknown as NissoApi
  const onSelect = vi.fn()
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const there = item({ key: '@v|kanban:main:t9', title: 'There', taskId: 't9', machine: { id: 'v', kind: 'vps', bot: 'Anna' } })
  const view = (key: string | null) => <PaneHostProvider value={host}><InboxPage items={[item({}), there]} selectedKey={key} onSelect={onSelect} /></PaneHostProvider>
  const { rerender } = render(view(null))
  const row = (await screen.findByRole('button', { name: /There/ })).closest('li')!
  expect(await within(row).findByText('VPS')).toBeInTheDocument()
  expect(within(row).getByText('Anna')).toBeInTheDocument()
  expect(within(screen.getByRole('button', { name: /First/ })).getByText('Mac')).toBeInTheDocument()
  expect(within(row).queryByRole('button', { name: /snooze/i })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /There/ }))
  expect(onSelect).toHaveBeenCalledWith('@v|kanban:main:t9')
  rerender(view('kanban:main:t1'))
  expect(screen.getByText('1 / 1')).toBeInTheDocument()
})
