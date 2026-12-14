import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { Tasks } from '../pages/Tasks'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

const NOW = Math.floor(Date.now() / 1000)
const task = (id: string, title: string, status: string, over: Record<string, unknown> = {}) => ({ id, title, assignee: 'Vesper', status, comment_count: 0, latest_summary: null, ...over })

function setup(over: Partial<Record<keyof NissoApi, unknown>> = {}) {
  const api = {
    boards: vi.fn(async () => [{ slug: 'web', name: 'acme-web', total: 4 }]),
    board: vi.fn(async () => ({
      columns: [
        { name: 'review', tasks: [task('a', 'Schema markup', 'review', { completed_at: NOW - 3600, comment_count: 3 })] },
        { name: 'blocked', tasks: [task('b', 'Meta account', 'blocked', { assignee: 'Nisso', latest_summary: 'No permission. Ask for access.' })] },
        { name: 'running', tasks: [task('c', 'Prices', 'running', { assignee: 'Rowan', started_at: NOW - 300 })] },
        { name: 'done', tasks: [task('d', 'Sitemap', 'done', { assignee: 'Nim' })] }
      ]
    })),
    taskDetail: vi.fn(async (_b: string, id: string) => ({ task: { id, title: 'Schema markup', status: 'review', assignee: 'Vesper' }, comments: [], attachments: [] })),
    assignees: vi.fn(async () => ['Vesper']),
    updateTask: vi.fn(async () => ({})),
    copyText: vi.fn(async () => {}),
    onBoardChanged: vi.fn(() => () => {}),
    ...over
  } as unknown as NissoApi
  window.nisso = api
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  render(<PaneHostProvider value={host}><Tasks /></PaneHostProvider>)
  return { api, host }
}

beforeEach(() => localStorage.clear())

test('opens in the List view: tabs with counts, groups in status order, rows with meta and need line', async () => {
  setup()
  await screen.findByText('Schema markup')
  expect(screen.getByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('tab', { name: 'Active 3' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('tab', { name: 'Needs you 2' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Done 1' })).toBeInTheDocument()
  expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['In review', 'Blocked', 'Running'])
  expect(screen.getByText('Vesper · acme-web · done 1 h ago · 3 comments')).toBeInTheDocument()
  expect(screen.queryByText(/◎/)).toBeNull()
  expect(screen.getByText('Needs you: review the result')).toBeInTheDocument()
  expect(screen.getByText('Blocked: No permission')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('tab', { name: 'Done 1' }))
  expect(screen.getByText('Sitemap')).toBeInTheDocument()
  expect(screen.queryByText('Prices')).toBeNull()
})

test('the view switch is remembered; Board shows the columns', async () => {
  setup()
  await screen.findByText('Schema markup')
  await userEvent.click(screen.getByRole('button', { name: 'Board' }))
  expect(document.querySelector('[data-column="review"]')).not.toBeNull()
  expect(localStorage.getItem('nisso.tasks.view')).toBe('board')
})

test('bot filter narrows both views', async () => {
  setup()
  await screen.findByText('Schema markup')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Bot' }), 'Rowan')
  expect(screen.queryByText('Schema markup')).toBeNull()
  expect(screen.getByText('Prices')).toBeInTheDocument()
})

test('a row opens the shared panel; the Done button of the For you kell banner marks it done', async () => {
  const { api } = setup()
  await userEvent.click(await screen.findByRole('button', { name: /Schema markup/ }))
  const panel = await screen.findByLabelText('Task details')
  await within(panel).findByText('Needs you: review the result and mark it Done.')
  await userEvent.click(within(panel).getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('web', 'a', { status: 'done' }))
})
