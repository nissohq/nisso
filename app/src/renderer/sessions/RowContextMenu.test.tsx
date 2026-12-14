import { fireEvent, render, screen } from '@testing-library/react'
import type { SessionListItem } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { SessionList } from './SessionList'

const row = (id: string): SessionListItem => ({ id, title: `Title ${id}`, preview: null, lastActive: 1_700_000_000, source: 'desktop', profile: 'nim' })

async function setup() {
  window.nisso = { sessions: vi.fn(async () => [row('a')]), onChatEvent: vi.fn(() => () => {}) } as unknown as NissoApi
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  render(
    <PaneHostProvider value={host}>
      <SessionList selectedId={null} onSelect={vi.fn()} />
    </PaneHostProvider>
  )
  fireEvent.contextMenu(await screen.findByText('Title a'), { clientX: 10, clientY: 20 })
  return host
}
const tab = { kind: 'chat', title: 'Title a', sessionId: 'a', profile: 'nim' }

test('right-click a session row opens a context menu with "Open in a new tab"', async () => {
  await setup()
  expect(screen.getByRole('menuitem', { name: 'Open in new tab' })).toBeInTheDocument()
})

test('"Open in a new tab" calls paneHost.open with the chat tab and closes the menu', async () => {
  const host = await setup()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open in new tab' }))
  expect(host.open).toHaveBeenCalledWith(tab)
  expect(screen.queryByRole('menu')).toBeNull()
})

test('menu closes on Escape and on outside click', async () => {
  await setup()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.contextMenu(screen.getByText('Title a'))
  expect(screen.getByRole('menu')).toBeInTheDocument()
  fireEvent.mouseDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
})
