import { render, screen } from '@testing-library/react'
import { renderTab } from './renderers'
import { createPaneStore } from './store'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'

test('renderTab dispatches a url tab to the UrlView via the renderers map', () => {
  const store = createPaneStore(null)
  const ctx = { items: [], close: store.close, retitle: store.retitle, retarget: store.retarget }
  render(<>{renderTab({ id: 't1', kind: 'url', url: 'http://127.0.0.1:9119/x', title: 'x' }, ctx)}</>)
  expect(document.querySelector('iframe')).toHaveAttribute('src', 'http://127.0.0.1:9119/x')
  expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument()
})

test('an item tab keeps the last snapshot (marked Closed, no actions) once the item resolves', async () => {
  window.nisso = {
    bots: vi.fn(async () => []),
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'Report', status: 'review' }, comments: [], attachments: [], events: [] })),
    approve: vi.fn(async () => {})
  } as unknown as NissoApi
  const store = createPaneStore(null)
  const item: InboxItem = { key: 'kanban:main:t1', kind: 'approval', title: 'Report', who: 'alfa', board: 'main', taskId: 't1', at: 1 }
  const tab = { id: 'i1', kind: 'item' as const, itemKey: item.key, title: 'Report' }
  const ctx = (items: InboxItem[]) => ({ items, close: store.close, retitle: store.retitle, retarget: store.retarget })
  const Tab = ({ items }: { items: InboxItem[] }) => <>{renderTab(tab, ctx(items))}</>
  const { rerender } = render(<Tab items={[item]} />)
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument()
  rerender(<Tab items={[]} />)
  expect(screen.getByRole('heading', { name: 'Report' })).toBeInTheDocument()
  expect(screen.getByText('Closed')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  expect(screen.queryByText('Opening…')).toBeNull()
})

test('an item tab with no snapshot yet shows the placeholder', () => {
  const store = createPaneStore(null)
  render(<>{renderTab({ id: 'i1', kind: 'item', itemKey: 'nope', title: 'X' }, { items: [], close: store.close, retitle: store.retitle, retarget: store.retarget })}</>)
  expect(screen.getByText('Opening…')).toBeInTheDocument()
})
