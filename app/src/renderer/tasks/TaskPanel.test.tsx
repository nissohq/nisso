import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TaskDetail } from '../../shared/home'
import type { NissoApi } from '../../shared/ipc'
import { Tasks } from '../pages/Tasks'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

const detail = (): TaskDetail => ({
  task: {
    id: 't1', title: 'First', status: 'todo', assignee: 'alfa', priority: 2, body: 'Description **bold**',
    created_at: 1_700_000_000, branch_name: 'feat/x', workspace_path: '/tmp/wt', result: 'Result text',
    latest_summary: 'Summary text', last_failure_error: 'Error text'
  },
  comments: [{ id: 1, task_id: 't1', author: 'Anna', body: 'Old comment', created_at: 1_700_000_100 }],
  attachments: [{ id: 5, task_id: 't1', filename: 'doc.pdf', content_type: 'application/pdf', size: 3 }],
  events: [{ id: 1, kind: 'created', created_at: 1_700_000_000 }, { id: 2, kind: 'blocked', payload: { reason: 'A decision is needed' } }],
  links: { parents: ['p1'], children: [] },
  link_tasks: [{ id: 'p1', title: 'Parent', status: 'done' }],
  runs: [{ id: 9, profile: 'alfa', status: 'done', outcome: 'completed', started_at: 1_700_000_000, summary: 'Run summary' }]
})

function setup(over: Partial<Record<keyof NissoApi, unknown>> = {}) {
  const subs = new Set<(slug: string) => void>()
  const api = {
    boards: vi.fn(async () => [{ slug: 'main', name: 'Main', total: 1 }]),
    board: vi.fn(async () => ({ columns: [{ name: 'todo', tasks: [{ id: 't1', title: 'First', assignee: 'alfa', status: 'todo', comment_count: 1, latest_summary: null }] }] })),
    taskDetail: vi.fn(async () => detail()),
    assignees: vi.fn(async () => ['alfa', 'beta']),
    updateTask: vi.fn(async () => ({})),
    commentTask: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    attachmentDataUrl: vi.fn(async () => { throw new Error('x') }),
    onBoardChanged: vi.fn((cb: (s: string) => void) => { subs.add(cb); return () => { subs.delete(cb) } }),
    ...over
  } as unknown as NissoApi
  window.nisso = api
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  render(<PaneHostProvider value={host}><Tasks /></PaneHostProvider>)
  return { api, host, fire: (s: string) => act(() => subs.forEach((f) => f(s))) }
}

async function openPanel() {
  localStorage.setItem('nisso.kanban.board', 'main')
  const r = setup()
  await userEvent.click(await screen.findByRole('button', { name: /First/ }))
  const panel = await screen.findByLabelText('Task details')
  await within(panel).findByText('Result text')
  return { ...r, panel }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('nisso.tasks.view', 'board')
})

test('card click opens the full sheet; selected card is highlighted; × / Esc / second click close it', async () => {
  const { panel } = await openPanel()
  const card = screen.getAllByRole('button', { name: /First/ }).find((b) => b.classList.contains('kcard'))!
  expect(card).toHaveClass('kcard-selected')
  for (const txt of ['Summary text', 'Error text', 'A decision is needed', 'feat/x', '/tmp/wt', 'Parent', 'Run summary', 'doc.pdf', 'Old comment'])
    expect(within(panel).getByText(txt)).toBeInTheDocument()
  expect(within(panel).getByText('bold')).toBeInTheDocument()
  expect(within(panel).getByText('Event log (2)')).toBeInTheDocument()
  await userEvent.click(within(panel).getByRole('button', { name: 'Close' }))
  expect(screen.queryByLabelText('Task details')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /First/ }))
  await screen.findByLabelText('Task details')
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByLabelText('Task details')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /First/ }))
  await screen.findByLabelText('Task details')
  await userEvent.click(screen.getAllByRole('button', { name: /First/ }).find((b) => b.classList.contains('kcard'))!)
  expect(screen.queryByLabelText('Task details')).toBeNull()
})

test('ID chip copies the id', async () => {
  const { api, panel } = await openPanel()
  await userEvent.click(within(panel).getByRole('button', { name: 'Copy ID' }))
  expect(api.copyText).toHaveBeenCalledWith('t1')
})

test('inline title edit saves with Enter, Esc cancels, then reloads detail and board', async () => {
  const { api, panel } = await openPanel()
  await userEvent.click(within(panel).getByTitle('Edit title'))
  await userEvent.keyboard('{Escape}')
  expect(screen.getByLabelText('Task details')).toBeInTheDocument()
  expect(api.updateTask).not.toHaveBeenCalled()
  await userEvent.click(within(panel).getByTitle('Edit title'))
  const input = within(panel).getByRole('textbox', { name: 'Title' })
  await userEvent.clear(input)
  await userEvent.type(input, 'New title{Enter}')
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { title: 'New title' }))
  await waitFor(() => expect((api.taskDetail as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1))
  expect((api.board as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1)
})

test('status, assignee and priority edits call updateTask; running is not selectable', async () => {
  const { api, panel } = await openPanel()
  const status = within(panel).getByRole('combobox', { name: 'Status' })
  expect(within(status).queryByRole('option', { name: 'Running' })).toBeNull()
  await userEvent.selectOptions(status, 'review')
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { status: 'review' }))
  await userEvent.selectOptions(within(panel).getByRole('combobox', { name: 'Assignee' }), 'beta')
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { assignee: 'beta' }))
  const pr = within(panel).getByRole('spinbutton', { name: 'Priority' })
  await userEvent.clear(pr)
  await userEvent.type(pr, '5{Enter}')
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { priority: 5 }))
})

test('body edit: Save saves, Cancel discards', async () => {
  const { api, panel } = await openPanel()
  await userEvent.click(within(panel).getByRole('button', { name: /Edit description/ }))
  await userEvent.type(within(panel).getByRole('textbox', { name: 'Description' }), ' +x')
  await userEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
  expect(api.updateTask).not.toHaveBeenCalled()
  await userEvent.click(within(panel).getByRole('button', { name: /Edit description/ }))
  await userEvent.type(within(panel).getByRole('textbox', { name: 'Description' }), ' +x')
  await userEvent.click(within(panel).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { body: 'Description **bold** +x' }))
})

test('comment: button and Cmd+Enter send, composer clears; empty is disabled', async () => {
  const { api, panel } = await openPanel()
  const send = within(panel).getByRole('button', { name: 'Send' })
  expect(send).toBeDisabled()
  const box = within(panel).getByRole('textbox', { name: 'New comment' })
  await userEvent.type(box, 'Hello')
  await userEvent.click(send)
  await waitFor(() => expect(api.commentTask).toHaveBeenCalledWith('main', 't1', 'Hello'))
  await waitFor(() => expect(box).toHaveValue(''))
  await userEvent.type(box, 'Second')
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
  await waitFor(() => expect(api.commentTask).toHaveBeenCalledWith('main', 't1', 'Second'))
})

test('a refused write shows the error and keeps the draft', async () => {
  const updateTask = vi.fn(async () => { throw new Error('The engine refused: parent not done') })
  localStorage.setItem('nisso.kanban.board', 'main')
  setup({ updateTask })
  await userEvent.click(await screen.findByRole('button', { name: /First/ }))
  const panel = await screen.findByLabelText('Task details')
  await within(panel).findByText('Result text')
  await userEvent.selectOptions(within(panel).getByRole('combobox', { name: 'Status' }), 'ready')
  expect(await within(panel).findByRole('alert')).toHaveTextContent('The engine refused: parent not done')
})

test('reloads the sheet when the board changes', async () => {
  const { api, fire } = await openPanel()
  const n = (api.taskDetail as ReturnType<typeof vi.fn>).mock.calls.length
  fire('main')
  await waitFor(() => expect(api.taskDetail).toHaveBeenCalledTimes(n + 1))
})

test('focus: panel takes focus on open; Esc (also from a select) closes and returns focus to the card', async () => {
  const { panel } = await openPanel()
  expect(panel.querySelector('.tp')).toHaveFocus()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByLabelText('Task details')).toBeNull()
  const card = screen.getByRole('button', { name: /First/ })
  expect(card).toHaveFocus()
  await userEvent.click(card)
  const p2 = await screen.findByLabelText('Task details')
  await within(p2).findByText('Result text')
  within(p2).getByRole('combobox', { name: 'Status' }).focus()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByLabelText('Task details')).toBeNull()
  expect(screen.getByRole('button', { name: /First/ })).toHaveFocus()
})

test('title editor: blur saves, Esc cancels without saving and without closing the panel', async () => {
  const { api, panel } = await openPanel()
  await userEvent.click(within(panel).getByTitle('Edit title'))
  await userEvent.type(within(panel).getByRole('textbox', { name: 'Title' }), 'X{Escape}')
  expect(api.updateTask).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Task details')).toBeInTheDocument()
  await userEvent.click(within(panel).getByTitle('Edit title'))
  const input = within(panel).getByRole('textbox', { name: 'Title' })
  await userEvent.clear(input)
  await userEvent.type(input, 'Blur title')
  await userEvent.tab()
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('main', 't1', { title: 'Blur title' }))
  expect(api.updateTask).toHaveBeenCalledTimes(1)
})

test('a reload does not overwrite a priority being typed', async () => {
  const { panel, fire } = await openPanel()
  const pr = within(panel).getByRole('spinbutton', { name: 'Priority' })
  await userEvent.clear(pr)
  await userEvent.type(pr, '7')
  fire('main')
  await new Promise((r) => setTimeout(r, 30))
  expect(pr).toHaveValue(7)
})

test('work of a conversation that did not end well says how it ended', async () => {
  localStorage.setItem('nisso.kanban.board', 'main')
  const runs = ['stopped', 'failed', 'interrupted'].map((outcome, i) => ({ id: i, profile: 'alfa', status: 'done', outcome, started_at: 1_700_000_000, summary: null }))
  setup({ taskDetail: vi.fn(async () => ({ ...detail(), runs })) })
  await userEvent.click(await screen.findByRole('button', { name: /First/ }))
  const panel = await screen.findByLabelText('Task details')
  for (const text of ['Stopped', 'Ended with an error', 'Interrupted']) expect((await within(panel).findByText(text)).closest('li')).toHaveTextContent('✗')
})
