import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DocEntry, DocListing } from '../../shared/docs'
import type { DirEntry } from '../../shared/files'
import { DOCS_PLACE_LABEL } from '../../shared/docs'
import type { NissoApi } from '../../shared/ipc'
import { Files } from '../pages/Files'

vi.mock('./DocEditor', () => ({
  DocEditor: (p: { path: string; sideOpen?: boolean; onToggleSide?(): void }) => (
    <div data-testid="editor">
      {p.path}
      <button type="button" onClick={p.onToggleSide}>
        {p.sideOpen ? 'Hide folders' : 'Show folders'}
      </button>
    </div>
  )
}))
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

const R = '/h/Documents/Nisso'
const d = (dir: string, name: string, isDir = false, extra: Partial<DocEntry> = {}): DocEntry => ({ name, path: `${dir}/${name}`, isDir, hidden: name.startsWith('.'), ...extra })

const LIST: Record<string, DocEntry[]> = {
  [R]: [d(R, 'acme', true), d(R, 'finance', true), d(R, 'q1.md', false, { title: 'Q1 plan', icon: '🎯', author: 'nim', sizeLabel: '1 240 word', editing: 'nim' }), d(R, 'logo.png', false, { sizeLabel: '84 KB' })],
  [`${R}/acme`]: [d(`${R}/acme`, 'x.md', false, { title: 'X' })],
  '/h/DEV': [d('/h/DEV', 'readme.md')]
}
const TREE: Record<string, DirEntry[]> = {
  [R]: [d(R, 'acme', true), d(R, 'finance', true)],
  [`${R}/acme`]: [],
  [`${R}/finance`]: []
}

function setup(over: Partial<NissoApi> = {}, nav: Partial<Nav> = {}) {
  const docsList = vi.fn(async (path: string): Promise<DocListing> => ({ entries: LIST[path] ?? [] }))
  const docMove = vi.fn(async (paths: string[], dest: string) => paths.map((p) => `${dest}/${p.split('/').pop()}`))
  const docSetFavorite = vi.fn(async (path: string, on: boolean) => ({ favorites: on ? [path] : [] }))
  window.nisso = {
    docsPlaces: vi.fn(async () => [
      { label: 'DEV', path: '/h/DEV' },
      { label: DOCS_PLACE_LABEL, path: R },
      { label: 'Home', path: '/h' }
    ]),
    docsList,
    docsPrefs: vi.fn(async () => ({ favorites: [] })),
    docSetFavorite,
    docMove,
    docTrash: vi.fn(async () => {}),
    docRename: vi.fn(async (p: string, n: string) => p.replace(/[^/]+$/, n)),
    docMkdir: vi.fn(async (p: string, n: string) => `${p}/${n}`),
    docCreate: vi.fn(async (dir: string) => `${dir}/untitled-document.md`),
    fsList: vi.fn(async (path: string) => ({ entries: TREE[path] ?? [] })),
    searchFiles: vi.fn(async () => []),
    revealInFinder: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    ...over
  } as unknown as NissoApi
  const open = vi.fn()
  const host = { open, close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null } as PaneHost
  const navValue = { route: 'files', navigate() {}, openSession() {}, openBot() {}, openFile() {}, consumeReveal: vi.fn(), ...nav } as Nav
  const view = render(
    <PaneHostProvider value={host}>
      <NavProvider value={navValue}>
        <Files />
      </NavProvider>
    </PaneHostProvider>
  )
  return { docsList, docMove, docSetFavorite, open, nav: navValue, ...view }
}

beforeEach(() => window.localStorage.clear())

test('an open document keeps the folder tree beside it; the editor toggles it and the choice is remembered', async () => {
  setup()
  await screen.findByText('Q1 plan')
  await userEvent.dblClick(screen.getByText('Q1 plan'))
  expect(await screen.findByTestId('editor')).toHaveTextContent(`${R}/q1.md`)
  expect(screen.getByLabelText('Places and folders')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Hide folders' }))
  expect(screen.queryByLabelText('Places and folders')).not.toBeInTheDocument()
  expect(window.localStorage.getItem('nisso.docs.editorSide')).toBe('0')
  await userEvent.click(screen.getByRole('button', { name: 'Show folders' }))
  expect(screen.getByLabelText('Places and folders')).toBeInTheDocument()
})

test('clicking a folder in the tree while editing leaves the document for that folder', async () => {
  setup()
  await screen.findByText('Q1 plan')
  await userEvent.dblClick(screen.getByText('Q1 plan'))
  await screen.findByTestId('editor')
  await userEvent.click(await screen.findByRole('treeitem', { name: /acme/ }))
  expect(await screen.findByText('X')).toBeInTheDocument()
  expect(screen.queryByTestId('editor')).not.toBeInTheDocument()
})
