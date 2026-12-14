import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionTask } from '../../shared/home'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { ChatView } from './ChatView'
import { TaskTab } from './panel/TaskTab'
import { mockChatApi } from './testApi'

const tasks: SessionTask[] = [
  { id: 't1', board: 'main', title: 'Write the report', assignee: 'alfa', priority: 2, status: 'running' },
  { id: 't2', board: 'main', title: 'Review it', assignee: 'beta', priority: null, status: 'review' },
  { id: 't3', board: 'b2', title: 'Collect data', assignee: null, priority: null, status: 'ready' },
  { id: 't4', board: 'main', title: 'Finished thing', assignee: 'alfa', priority: null, status: 'done' }
]

const host = (): PaneHost => ({ openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null })
const nav = (): Nav => ({ route: 'home', navigate: vi.fn(), openSession() {}, openBot() {}, openFile() {}, consumeReveal() {} })

test('a single info button toggles the sidebar (no separate tasks/artifacts buttons)', async () => {
  const m = mockChatApi()
  ;(m.api as any).sessionTasks = vi.fn(async () => tasks)
  render(<ChatView storedId="s1" profile="default" />)
  const btn = await screen.findByRole('button', { name: 'Information' })
  expect(screen.queryByRole('button', { name: /Tasks \(/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /Artifacts/ })).toBeNull()
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  await userEvent.click(btn)
  expect(screen.getByRole('complementary', { name: 'Information' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  await userEvent.click(btn)
  await userEvent.click(btn)
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  expect((m.api as any).sessionTasks).toHaveBeenCalledWith('s1', 'default')
})

test('the sidebar has Tasks and Artifacts tabs; the tab switches content', async () => {
  const m = mockChatApi()
  ;(m.api as any).sessionTasks = vi.fn(async () => tasks)
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  const tabs = screen.getAllByRole('tab')
  expect(tabs.map((x) => x.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['Tasks 4', 'Artifacts 0', 'Browser', 'Screen'])
  expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByText('Write the report')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('tab', { name: /Artifacts/ }))
  expect(screen.getByRole('tab', { name: /Artifacts/ })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByText('Write the report')).toBeNull()
})

test('refreshes when a board changes', async () => {
  const m = mockChatApi()
  let cb: (s: string) => void = () => {}
  ;(m.api as any).sessionTasks = vi.fn(async () => tasks.slice(0, 1))
  ;(m.api as any).onBoardChanged = vi.fn((f: (s: string) => void) => {
    cb = f
    return () => {}
  })
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  await screen.findByRole('tab', { name: /Tasks 1/ })
  ;(m.api as any).sessionTasks.mockResolvedValue(tasks)
  cb('main')
  await screen.findByRole('tab', { name: /Tasks 4/ })
})

test('groups the session\'s tasks by status, in the plan\'s order', () => {
  render(<TaskTab tasks={tasks} onOpen={() => {}} />)
  const g = (n: string) => within(screen.getByRole('region', { name: n }))
  expect(g('Running').getByText('Write the report')).toBeInTheDocument()
  expect(g('In review').getByText('Review it')).toBeInTheDocument()
  expect(g('In review').getByText('Your turn: review it')).toBeInTheDocument()
  expect(g('To do').getByText('Collect data')).toBeInTheDocument()
  expect(g('Done').getByText('Finished thing')).toBeInTheDocument()
  expect(screen.getByText(/alfa · P2/)).toBeInTheDocument()
  expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['In review', 'Running', 'To do', 'Done'])
})

test('shows the empty state', () => {
  render(<TaskTab tasks={[]} onOpen={() => {}} />)
  expect(screen.getByText('No task in this conversation yet.')).toBeInTheDocument()
})

test('clicking a task hands it to the opener', async () => {
  const onOpen = vi.fn()
  render(<TaskTab tasks={tasks} onOpen={onOpen} />)
  await userEvent.click(screen.getByRole('button', { name: /Collect data/ }))
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ board: 'b2', id: 't3' }))
})

test('a task opens its sheet in the panel and the sheet closes back to the list', async () => {
  const m = mockChatApi()
  ;(m.api as any).sessionTasks = vi.fn(async () => tasks)
  ;(m.api as any).assignees = vi.fn(async () => ['alfa'])
  ;(m.api as any).onBoardChanged = vi.fn(() => () => {})
  ;(m.api as any).taskDetail = vi.fn(async (_b: string, id: string) => ({ task: { id, title: 'Collect data', status: 'ready' }, comments: [], attachments: [] }))
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  await userEvent.click(screen.getByRole('button', { name: /Collect data/ }))
  expect(await screen.findByRole('complementary', { name: 'Task details' })).toBeInTheDocument()
  expect((m.api as any).taskDetail).toHaveBeenCalledWith('b2', 't3')
  await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
  expect(await screen.findByRole('complementary', { name: 'Information' })).toBeInTheDocument()
})

test('the footer goes to the tasks page', async () => {
  const n = nav()
  render(
    <NavProvider value={n}>
      <TaskTab tasks={tasks} onOpen={() => {}} />
    </NavProvider>
  )
  await userEvent.click(screen.getByRole('button', { name: /Open in Tasks/ }))
  expect(n.navigate).toHaveBeenCalledWith('tasks')
})

test('the sidebar stays open per conversation until closed there', async () => {
  localStorage.removeItem('nisso.infoOpen')
  const m = mockChatApi()
  ;(m.api as any).sessionTasks = vi.fn(async () => tasks)
  const { rerender } = render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  expect(screen.getByRole('complementary', { name: 'Information' })).toBeInTheDocument()
  rerender(<ChatView storedId="s2" profile="default" />)
  await screen.findByRole('button', { name: 'Information' })
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  rerender(<ChatView storedId="s1" profile="default" />)
  expect(await screen.findByRole('complementary', { name: 'Information' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  rerender(<ChatView storedId="s2" profile="default" />)
  rerender(<ChatView storedId="s1" profile="default" />)
  await screen.findByRole('button', { name: 'Information' })
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
})
