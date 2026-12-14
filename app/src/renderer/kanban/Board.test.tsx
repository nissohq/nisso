import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { BoardView, TaskCard } from '../../shared/home'
import type { NissoApi } from '../../shared/ipc'
import { Tasks } from '../pages/Tasks'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

const card = (id: string, title: string, status: string, extra: Partial<TaskCard> = {}): TaskCard => ({
  id, title, assignee: null, status, comment_count: 0, latest_summary: null, ...extra
})

const views: Record<string, BoardView> = {
  main: {
    columns: [
      { name: 'done', tasks: [card('d1', 'Finished thing', 'done')] },
      { name: 'triage', tasks: [] },
      { name: 'running', tasks: [card('r1', 'Running', 'running', { assignee: 'alfa', comment_count: 3 })] },
      { name: 'scheduled', tasks: [] },
      { name: 'blocked', tasks: [card('b1', 'Blocked', 'blocked', { assignee: 'beta' })] },
      { name: 'todo', tasks: [card('t1', 'To do', 'todo', { assignee: 'gamma' })] },
      { name: 'ready', tasks: [] },
      { name: 'review', tasks: [] }
    ]
  },
  side: {
    columns: [
      { name: 'todo', tasks: [card('s1', 'Side', 'todo')] },
      { name: 'triage', tasks: [card('s2', 'To sort', 'triage')] }
    ]
  }
}

function setup(over: Partial<Record<keyof NissoApi, unknown>> = {}, server: 'up' | 'down' = 'up', compact = false) {
  let changed: ((slug: string) => void) | null = null
  const api = {
    boards: vi.fn(async () => [{ slug: 'main', name: 'Main', total: 4 }, { slug: 'side', name: 'Side board', total: 2 }]),
    board: vi.fn(async (slug: string) => views[slug]),
    taskDetail: vi.fn(async (_b: string, id: string) => ({ task: { id, title: 'T ' + id, status: 'todo' }, comments: [], attachments: [] })),
    assignees: vi.fn(async () => ['alfa']),
    updateTask: vi.fn(async () => ({})),
    commentTask: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    onBoardChanged: vi.fn((cb: (slug: string) => void) => {
      changed = cb
      return () => { changed = null }
    }),
    ...over
  } as unknown as NissoApi
  window.nisso = api
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const ui = (sv: 'up' | 'down') => <PaneHostProvider value={host}><Tasks server={sv} compact={compact} /></PaneHostProvider>
  const view = render(ui(server))
  return { api, host, fire: (slug: string) => act(() => changed?.(slug)), view, setServer: (sv: 'up' | 'down') => view.rerender(ui(sv)) }
}

const headNames = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.querySelector('.kanban-col-name')?.textContent)

const STORE_KEY = 'nisso.kanban.board'
beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('nisso.tasks.view', 'board')
})
const pick = (slug: string) => localStorage.setItem(STORE_KEY, slug)

test('renders columns in fixed order and hides empty triage/scheduled', async () => {
  pick('main')
  setup()
  await screen.findByText('Finished thing')
  expect(headNames()).toEqual(['To do', 'Ready', 'Running', 'Blocked', 'In review', 'Done'])
  const run = screen.getByRole('button', { name: /^Running/ })
  expect(within(run).getByText('alfa')).toBeInTheDocument()
  expect(within(run).getByText('3')).toBeInTheDocument()
  expect(run.querySelector('.dot-working')).not.toBeNull()
  expect(screen.getByRole('button', { name: /Blocked/ }).querySelector('.dot-stuck')).not.toBeNull()
  const todo = screen.getByRole('button', { name: /To do/ })
  expect(todo.querySelector('.dot')).not.toBeNull()
  expect(todo.querySelector('.dot-working, .dot-stuck')).toBeNull()
})

test('cmd-click on a card opens the task in a pane tab, not the side panel', async () => {
  pick('main')
  const { host } = setup()
  const btn = await screen.findByRole('button', { name: /Running/ })
  fireEvent.click(btn, { metaKey: true })
  expect(host.openTask).toHaveBeenCalledWith('main', 'r1')
  expect(screen.queryByLabelText('Task details')).toBeNull()
})

test('all-boards view merges columns and labels cards with board', async () => {
  pick('main')
  const { host, api } = setup()
  await screen.findByText('Finished thing')
  expect(screen.getByRole('option', { name: 'All boards' })).toBeInTheDocument()
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Board' }), 'all')
  await screen.findByText('Side')
  expect(api.board).toHaveBeenCalledWith('side')
  expect(headNames()).toEqual(['Inbox', 'To do', 'Ready', 'Running', 'Blocked', 'In review', 'Done'])
  const side = screen.getByText('Side').closest('button')!
  expect(within(side).getByText('Side board')).toBeInTheDocument()
  expect(within(screen.getByRole('button', { name: /Running/ })).getByText('Main')).toBeInTheDocument()
  await userEvent.click(side)
  expect(api.taskDetail).toHaveBeenCalledWith('side', 's1')
  expect(host.openTask).not.toHaveBeenCalled()
})

test('refetches on onBoardChanged for the shown board', async () => {
  pick('main')
  const { api, fire } = setup()
  await screen.findByText('Finished thing')
  const n = (api.board as ReturnType<typeof vi.fn>).mock.calls.length
  fire('side')
  await new Promise((r) => setTimeout(r, 20))
  expect(api.board).toHaveBeenCalledTimes(n)
  fire('main')
  await waitFor(() => expect(api.board).toHaveBeenCalledTimes(n + 1))
})

test('remembers the selected board in localStorage', async () => {
  pick('main')
  const first = setup()
  await screen.findByText('Finished thing')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Board' }), 'side')
  await screen.findByText('Side')
  expect(localStorage.getItem(STORE_KEY)).toBe('side')
  first.view.unmount()
  setup()
  await screen.findByText('Side')
  expect(screen.getByRole('combobox', { name: 'Board' })).toHaveValue('side')
})

test('shows Unavailable. when the board list fails', async () => {
  setup({ boards: vi.fn(async () => { throw new Error('x') }) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

test('shows Unavailable. when a board fails to load', async () => {
  setup({ board: vi.fn(async () => { throw new Error('x') }) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

test('column headers use Hungarian labels; unknown columns keep their raw name', async () => {
  pick('main')
  setup({ board: vi.fn(async () => ({ columns: [
    { name: 'todo', tasks: [] },
    { name: 'scheduled', tasks: [card('x1', 'Later', 'scheduled')] },
    { name: 'weird', tasks: [card('w1', 'Furcsa', 'weird')] }
  ] })) })
  await screen.findByText('Furcsa')
  expect(headNames()).toEqual(['To do', 'Scheduled', 'Ready', 'Running', 'Blocked', 'In review', 'Done', 'weird'])
})

test('server down -> up refetches the board list and the board', async () => {
  pick('main')
  const boards = vi.fn()
    .mockRejectedValueOnce(new Error('down'))
    .mockResolvedValue([{ slug: 'main', name: 'Main', total: 4 }])
  const { setServer, api } = setup({ boards }, 'down')
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  setServer('up')
  expect(await screen.findByText('Finished thing')).toBeInTheDocument()
  expect(boards).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Unavailable.')).toBeNull()
  const n = (api.board as ReturnType<typeof vi.fn>).mock.calls.length
  setServer('down')
  setServer('up')
  await waitFor(() => expect(boards).toHaveBeenCalledTimes(3))
  await waitFor(() => expect(api.board).toHaveBeenCalledTimes(n + 1))
})

test('retries the board list after a failure and refreshes it every 5 min', async () => {
  vi.useFakeTimers()
  try {
    pick('main')
    const boards = vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue([{ slug: 'main', name: 'Main', total: 4 }])
    setup({ boards })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(boards).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(boards).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Finished thing')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    expect(boards).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

const colOf = (name: string) => document.querySelector(`[data-column="${name}"]`) as HTMLElement
const dt = () => ({ setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' })

test('drag & drop: dropping a card on another column moves it optimistically and calls updateTask', async () => {
  pick('main')
  const updateTask = vi.fn(() => new Promise(() => {})) // never settles: we look at the optimistic state
  setup({ updateTask })
  const card = (await screen.findByRole('button', { name: /To do/ }))
  const data = dt()
  fireEvent.dragStart(card, { dataTransfer: data })
  fireEvent.dragOver(colOf('review'), { dataTransfer: data })
  expect(colOf('review')).toHaveClass('kanban-col-over')
  fireEvent.drop(colOf('review'), { dataTransfer: data })
  expect(updateTask).toHaveBeenCalledWith('main', 't1', { status: 'review' })
  expect(within(colOf('review')).getByRole('button', { name: /To do/ })).toBeInTheDocument()
  expect(within(colOf('todo')).queryByRole('button', { name: /To do/ })).toBeNull()
  expect(colOf('review')).not.toHaveClass('kanban-col-over')
})

test('drag & drop: the running column and the own column refuse (no highlight)', async () => {
  pick('main')
  const updateTask = vi.fn(async () => ({}))
  setup({ updateTask })
  const card = await screen.findByRole('button', { name: /To do/ })
  const data = dt()
  fireEvent.dragStart(card, { dataTransfer: data })
  expect(colOf('running')).toHaveClass('kanban-col-refuse')
  expect(fireEvent.dragOver(colOf('running'), { dataTransfer: data })).toBe(true) // not default-prevented -> no drop allowed
  expect(colOf('running')).not.toHaveClass('kanban-col-over')
  fireEvent.drop(colOf('running'), { dataTransfer: data })
  fireEvent.dragOver(colOf('todo'), { dataTransfer: data })
  expect(colOf('todo')).not.toHaveClass('kanban-col-over')
  fireEvent.drop(colOf('todo'), { dataTransfer: data })
  expect(updateTask).not.toHaveBeenCalled()
})

test('drag & drop: a refused move reverts the card and shows the engine message', async () => {
  pick('main')
  const updateTask = vi.fn(async () => { throw new Error('The engine refused: parent not done') })
  setup({ updateTask })
  const card = await screen.findByRole('button', { name: /To do/ })
  const data = dt()
  fireEvent.dragStart(card, { dataTransfer: data })
  fireEvent.dragOver(colOf('done'), { dataTransfer: data })
  fireEvent.drop(colOf('done'), { dataTransfer: data })
  expect(await screen.findByRole('alert')).toHaveTextContent('The engine refused: parent not done')
  await waitFor(() => expect(within(colOf('todo')).getByRole('button', { name: /To do/ })).toBeInTheDocument())
  expect(within(colOf('done')).queryByRole('button', { name: /To do/ })).toBeNull()
})

test('drag & drop in the all-boards view keeps the card own board', async () => {
  pick('all')
  const updateTask = vi.fn(async () => ({}))
  setup({ updateTask })
  const card = (await screen.findByText('Side')).closest('button')!
  const data = dt()
  fireEvent.dragStart(card, { dataTransfer: data })
  fireEvent.dragOver(colOf('ready'), { dataTransfer: data })
  fireEvent.drop(colOf('ready'), { dataTransfer: data })
  expect(updateTask).toHaveBeenCalledWith('side', 's1', { status: 'ready' })
})

test('drag & drop: overlapping moves both stay put across a reload; errors are kept per card', async () => {
  pick('main')
  const rejects: ((e: Error) => void)[] = []
  const updateTask = vi.fn(() => new Promise((_, rej) => { rejects.push(rej) }))
  const { fire } = setup({ updateTask })
  const a = await screen.findByRole('button', { name: /To do/ })
  const data = dt()
  fireEvent.dragStart(a, { dataTransfer: data })
  fireEvent.dragOver(colOf('review'), { dataTransfer: data })
  fireEvent.drop(colOf('review'), { dataTransfer: data })
  const b = screen.getByRole('button', { name: /Blocked/ })
  fireEvent.dragStart(b, { dataTransfer: data })
  fireEvent.dragOver(colOf('ready'), { dataTransfer: data })
  fireEvent.drop(colOf('ready'), { dataTransfer: data })
  fire('main')
  await new Promise((r) => setTimeout(r, 30))
  expect(within(colOf('review')).getByRole('button', { name: /To do/ })).toBeInTheDocument()
  expect(within(colOf('ready')).getByRole('button', { name: /Blocked/ })).toBeInTheDocument()
  await act(async () => { rejects[0](new Error('first error')) })
  await act(async () => { rejects[1](new Error('second error')) })
  expect(await screen.findByText(/first error/)).toBeInTheDocument()
  expect(screen.getByText(/second error/)).toBeInTheDocument()
  await waitFor(() => expect(within(colOf('todo')).getByRole('button', { name: /To do/ })).toBeInTheDocument())
})

test('dropping the open task refreshes its panel', async () => {
  pick('main')
  const { api } = setup({ updateTask: vi.fn(async () => ({})) })
  await userEvent.click(await screen.findByRole('button', { name: /To do/ }))
  await screen.findByLabelText('Task details')
  const n = (api.taskDetail as ReturnType<typeof vi.fn>).mock.calls.length
  const data = dt()
  fireEvent.dragStart(screen.getByRole('button', { name: /To do/ }), { dataTransfer: data })
  fireEvent.dragOver(colOf('done'), { dataTransfer: data })
  fireEvent.drop(colOf('done'), { dataTransfer: data })
  await waitFor(() => expect((api.taskDetail as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(n))
})

describe('compact (phone)', () => {
  test('the list of tasks by status, with Active / Needs you / Done', async () => {
    pick('main')
    setup({}, 'up', true)
    expect(await screen.findByText('Running', { selector: '.tk-title' })).toBeInTheDocument()
    expect(screen.queryByText('Finished thing')).toBeNull()
    await userEvent.click(screen.getByRole('tab', { name: /^Done/ }))
    expect(screen.getByText('Finished thing')).toBeInTheDocument()
    expect(document.querySelector('.kcard')).toBeNull()
  })

  test('a tap calls host.openTask and renders no side panel', async () => {
    pick('main')
    const { host } = setup({}, 'up', true)
    await userEvent.click(await screen.findByText('To do', { selector: '.tk-title' }))
    expect(host.openTask).toHaveBeenCalledWith('main', 't1')
    expect(screen.queryByLabelText('Task details')).toBeNull()
  })

  test('another board can be picked', async () => {
    pick('main')
    setup({}, 'up', true)
    await screen.findByText('To do', { selector: '.tk-title' })
    await userEvent.selectOptions(document.querySelector('.m-filters select') as HTMLSelectElement, 'side')
    expect(await screen.findByText('Side', { selector: '.tk-title' })).toBeInTheDocument()
    expect(screen.queryByText('To do', { selector: '.tk-title' })).toBeNull()
  })
})
