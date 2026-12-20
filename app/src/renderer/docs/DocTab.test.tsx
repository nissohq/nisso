import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { createPaneStore } from '../pane/store'
import { renderTab } from '../pane/renderers'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

vi.mock('./DocEditor', () => ({
  DocEditor: (p: { path: string; place: { path: string } | null; onCrumb(p: string): void; onOpenDoc(p: string): void; onFavorite(on: boolean): void; onMoved?(p: string): void; favorite: boolean }) => (
    <div data-testid="editor">
      {p.path} in {p.place?.path}
      <button onClick={() => p.onCrumb('/h/Docs/a')}>crumb</button>
      <button onClick={() => p.onOpenDoc('/h/Docs/b.md')}>doc</button>
      <button onClick={() => p.onOpenDoc('/h/Docs/b.png')}>picture</button>
      <button aria-pressed={p.favorite} onClick={() => p.onFavorite(true)}>star</button>
      <button onClick={() => p.onMoved?.('/h/Docs/moved.md')}>moved</button>
    </div>
  )
}))
vi.mock('../viewers/FileViewer', () => ({ FileViewer: (p: { path: string }) => <div data-testid="viewer">{p.path}</div> }))

function setup(path: string, edit = true, repath?: (id: string, p: string) => void) {
  window.nisso = {
    docsPlaces: vi.fn(async () => [{ label: 'Home', path: '/h' }, { label: 'Docs', path: '/h/Docs' }]),
    docsPrefs: vi.fn(async () => ({ favorites: [] })),
    docSetFavorite: vi.fn(async (p: string) => ({ favorites: [p] }))
  } as unknown as NissoApi
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null } as PaneHost
  const openFile = vi.fn()
  const store = createPaneStore(null)
  render(
    <PaneHostProvider value={host}>
      <NavProvider value={{ route: 'files', navigate() {}, openSession() {}, openBot() {}, openFile, consumeReveal() {} } as Nav}>
        {renderTab({ id: 't', kind: 'file', path, title: 'a.md', ...(edit ? { edit } : {}) }, { items: [], close: store.close, retitle: store.retitle, retarget: store.retarget, repath })}
      </NavProvider>
    </PaneHostProvider>
  )
  return { host, openFile }
}

test('a document tab is the editor itself, and what is opened from it goes on in tabs', async () => {
  const { host, openFile } = setup('/h/Docs/a/x.md')
  expect(await screen.findByTestId('editor')).toHaveTextContent('/h/Docs/a/x.md in /h/Docs')
  await userEvent.click(screen.getByText('doc'))
  expect(host.open).toHaveBeenCalledWith({ kind: 'file', path: '/h/Docs/b.md', title: 'b.md', edit: true })
  await userEvent.click(screen.getByText('picture'))
  expect(host.open).toHaveBeenLastCalledWith({ kind: 'file', path: '/h/Docs/b.png', title: 'b.png' })
  await userEvent.click(screen.getByText('crumb'))
  expect(openFile).toHaveBeenCalledWith('/h/Docs/a', { folder: true })
  await userEvent.click(screen.getByText('star'))
  expect(screen.getByText('star')).toHaveAttribute('aria-pressed', 'true')
})

test('outside the shared folders, and for a tab that only shows a file, it is the viewer', async () => {
  setup('/elsewhere/x.md')
  expect(await screen.findByTestId('viewer')).toHaveTextContent('/elsewhere/x.md')
})

test('the raw view of a document that is open in the editor is another tab', () => {
  const store = createPaneStore(null)
  store.open({ kind: 'file', path: '/h/a.md', title: 'a.md', edit: true })
  store.open({ kind: 'file', path: '/h/a.md', title: 'a.md' })
  store.open({ kind: 'file', path: '/h/a.md', title: 'a.md', edit: true })
  expect(store.getState().tabs).toHaveLength(2)
  expect(store.getState().columns).toHaveLength(1)
})

test('a document moved elsewhere takes its tab along', async () => {
  const repath = vi.fn()
  setup('/h/Docs/a/x.md', true, repath)
  await userEvent.click(await screen.findByText('moved'))
  expect(repath).toHaveBeenCalledWith('t', '/h/Docs/moved.md')
})
