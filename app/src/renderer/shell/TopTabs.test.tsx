import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TopTabs } from './TopTabs'
import { createPaneStore, PaneStoreProvider } from '../pane/store'

function mount() {
  const store = createPaneStore(null)
  const view = render(
    <PaneStoreProvider value={store}>
      <input aria-label="outside" />
      <TopTabs />
    </PaneStoreProvider>
  )
  return { store, ...view }
}

test('renders a tab bar with a tab per open tab and marks the active one', () => {
  const { store } = mount()
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  const list = screen.getByRole('tablist')
  expect(within(list).getByRole('tab', { name: 'a.md' })).toHaveAttribute('aria-selected', 'false')
  expect(within(list).getByRole('tab', { name: 'b.md' })).toHaveAttribute('aria-selected', 'true')
})

test('an empty strip has no tabs, only the "+" button', () => {
  mount()
  expect(screen.queryByRole('tab')).toBeNull()
  expect(screen.getByRole('button', { name: 'New tab' })).toBeInTheDocument()
})

test('X button and middle-click close a tab', async () => {
  const { store } = mount()
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  await userEvent.click(screen.getByRole('button', { name: 'Close b.md' }))
  expect(screen.queryByRole('tab', { name: 'b.md' })).toBeNull()
  fireEvent(screen.getByRole('tab', { name: 'a.md' }), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
  expect(store.getState().tabs).toHaveLength(0)
})

test('clicking a tab focuses it', async () => {
  const { store } = mount()
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  await userEvent.click(screen.getByRole('tab', { name: 'a.md' }))
  expect(store.getState().active).toBe(store.getState().tabs[0].id)
  expect(screen.getByRole('tab', { name: 'a.md' })).toHaveClass('pane-tab-active')
  expect(screen.getByRole('tab', { name: 'b.md' })).not.toHaveClass('pane-tab-active')
})

test('a tab renders a kind icon, the title and a close button', () => {
  const { store } = mount()
  act(() => store.open({ kind: 'chat', title: 'Conversation', sessionId: 's1', profile: 'default' }))
  const tab = screen.getByRole('tab', { name: 'Conversation' })
  expect(tab.querySelector('svg.pane-tab-icon')).not.toBeNull()
  expect(within(tab).getByText('Conversation')).toBeInTheDocument()
  expect(within(tab).getByRole('button', { name: 'Close Conversation' })).toBeInTheDocument()
})

function closeRequest() {
  let handler: (() => boolean) | null = null
  window.nisso = { onPaneCloseRequest: vi.fn((cb: () => boolean) => ((handler = cb), () => (handler = null))) } as never
  return () => {
    let r = false
    act(() => void (r = handler!()))
    return r
  }
}

test('Cmd+W closes the active tab', () => {
  const request = closeRequest()
  const { store } = mount()
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  expect(request()).toBe(true)
  expect(screen.queryByRole('tab', { name: 'b.md' })).toBeNull()
  expect(screen.getByRole('tab', { name: 'a.md' })).toBeInTheDocument()
})

test('Cmd+W in a text field outside the tab UI is left to the window', () => {
  const request = closeRequest()
  const { store } = mount()
  act(() => store.open({ kind: 'file', path: '/a.md', title: 'a.md' }))
  screen.getByRole('textbox', { name: 'outside' }).focus()
  expect(request()).toBe(false)
  expect(store.getState().tabs).toHaveLength(1)
})

test('Cmd+W with no active tab is left to the window', () => {
  const request = closeRequest()
  mount()
  expect(request()).toBe(false)
})

test('the strip does not handle the Cmd+W keydown itself (the menu does)', () => {
  closeRequest()
  const { store } = mount()
  act(() => store.open({ kind: 'file', path: '/a.md', title: 'a.md' }))
  const e = new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true })
  act(() => void window.dispatchEvent(e))
  expect(e.defaultPrevented).toBe(false)
  expect(store.getState().tabs).toHaveLength(1)
})

test('the "+" button opens a new conversation tab and selects it', async () => {
  const { store } = mount()
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
  const tabs = store.getState().tabs
  expect(tabs).toHaveLength(3)
  expect(tabs[2]).toMatchObject({ kind: 'chat', sessionId: '', profile: 'default' })
  expect(store.getState().active).toBe(tabs[2].id)
})

test('"+" after a new-chat tab has adopted a session opens a fresh blank new-chat tab', async () => {
  const { store } = mount()
  await act(async () => store.open({ kind: 'chat', title: 'New conversation', sessionId: '', profile: 'default' }))
  const first = store.getState().tabs[0].id
  act(() => store.retarget(first, 'real1'))
  await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
  const tabs = store.getState().tabs
  expect(tabs).toHaveLength(2)
  expect(tabs[0]).toMatchObject({ id: first, sessionId: 'real1' })
  expect(tabs[1]).toMatchObject({ kind: 'chat', sessionId: '' })
})

test('⌘-click on a tab splits it into its own column with its own strip', async () => {
  const { PaneColumns } = await import('./PaneColumns')
  const { usePane } = await import('../pane/store')
  function Main() {
    const pane = usePane()
    return !pane.page && pane.columns.length > 1 ? <PaneColumns renderTab={(t) => <p>{`content: ${t.title}`}</p>} /> : null
  }
  const store = createPaneStore(null)
  render(
    <PaneStoreProvider value={store}>
      <TopTabs />
      <Main />
    </PaneStoreProvider>
  )
  act(() => {
    store.open({ kind: 'file', path: '/a.md', title: 'a.md' })
    store.open({ kind: 'file', path: '/b.md', title: 'b.md' })
  })
  expect(screen.getAllByRole('tablist', { name: 'Tabs' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('tab', { name: 'b.md' }), { metaKey: true })
  const strips = screen.getAllByRole('tablist', { name: 'Tabs' })
  expect(strips).toHaveLength(2)
  expect(within(strips[0]).getByRole('tab', { name: 'a.md' })).toBeInTheDocument()
  expect(within(strips[1]).getByRole('tab', { name: 'b.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByText('content: a.md')).toBeInTheDocument()
  expect(screen.getByText('content: b.md')).toBeInTheDocument()
  expect(screen.getAllByRole('separator', { name: 'Column width' })).toHaveLength(1)
  // closing the right column's only tab returns to the single strip
  fireEvent.click(within(strips[1]).getByRole('button', { name: 'Close b.md' }))
  expect(screen.getAllByRole('tablist', { name: 'Tabs' })).toHaveLength(1)
})
