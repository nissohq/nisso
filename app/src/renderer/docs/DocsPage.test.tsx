import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DocEntry, DocListing } from '../../shared/docs'
import type { DirEntry } from '../../shared/files'
import { DOCS_PLACE_LABEL } from '../../shared/docs'
import type { NissoApi } from '../../shared/ipc'
import { Files } from '../pages/Files'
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

function setup(over: Partial<NissoApi> = {}, nav: Partial<Nav> = {}, props: { onOpenDoc?(path: string): void } = {}) {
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
    fsRead: vi.fn(() => new Promise(() => {})),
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
        <Files {...props} />
      </NavProvider>
    </PaneHostProvider>
  )
  return { docsList, docMove, docSetFavorite, open, nav: navValue, ...view }
}

beforeEach(() => window.localStorage.clear())

const row = (name: string | RegExp) => screen.getAllByRole('row').find((r) => (typeof name === 'string' ? r.textContent?.includes(name) : name.test(r.textContent ?? '')))!

test('opens on Documents, lists titles, extensions, last author and the bot editing', async () => {
  const { docsList } = setup()
  expect(await screen.findByText('Q1 plan')).toBeInTheDocument()
  expect(docsList).toHaveBeenCalledWith(R, false)
  expect(screen.getByRole('heading', { name: DOCS_PLACE_LABEL })).toBeInTheDocument()
  expect(within(screen.getByLabelText('Places and folders')).getByRole('button', { name: new RegExp(`^.{0,2}${DOCS_PLACE_LABEL}`) })).toHaveAttribute('aria-current', 'true')
  const q1 = row('Q1 plan')
  expect(q1).toHaveTextContent('.md')
  expect(q1).toHaveTextContent('nim is editing…')
  expect(q1).toHaveTextContent('1 240 word')
  expect(screen.getByText(/4 items · double-click to open here/)).toBeInTheDocument()
})

test('folders and files open in place; a file that is not a document shows its preview on the page', async () => {
  const { open, docsList } = setup()
  await screen.findByText('Q1 plan')
  await userEvent.dblClick(screen.getByText('logo'))
  expect(window.nisso.fsRead).toHaveBeenCalledWith(`${R}/logo.png`)
  const path = screen.getByRole('navigation', { name: 'Path' })
  expect(path).toHaveTextContent('logo.png')
  await userEvent.click(within(path).getByRole('button', { name: DOCS_PLACE_LABEL }))
  await userEvent.dblClick(within(await screen.findByRole('grid')).getByText('acme'))
  expect(await screen.findByText('X')).toBeInTheDocument()
  expect(docsList).toHaveBeenLastCalledWith(`${R}/acme`, false)
  expect(open).not.toHaveBeenCalled()
})

test('cmd-click selects; a new tab is only in the right-click menu, and opens beside the other tabs, not in a new column', async () => {
  const { open } = setup()
  await screen.findByText('Q1 plan')
  fireEvent.click(screen.getByText('Q1 plan'), { metaKey: true })
  expect(await screen.findByText('1 selected')).toBeInTheDocument()
  expect(open).not.toHaveBeenCalled()
  fireEvent.contextMenu(row('Q1 plan'))
  await userEvent.click(within(screen.getByRole('menu')).getByText('Open in a new tab'))
  expect(open).toHaveBeenCalledWith({ kind: 'file', path: `${R}/q1.md`, title: 'q1.md', edit: true })
})

test('keyboard: arrows move, Enter opens, Space checks, Escape clears', async () => {
  const { open } = setup()
  await screen.findByText('Q1 plan')
  const grid = screen.getByRole('grid')
  grid.focus()
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}')
  await userEvent.keyboard(' ')
  expect(await screen.findByText('1 selected')).toBeInTheDocument()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByText('1 selected')).toBeNull()
  await userEvent.keyboard('{Enter}')
  expect(window.nisso.fsRead).toHaveBeenCalledWith(`${R}/logo.png`)
  expect(open).not.toHaveBeenCalled()
})

test('select two, move them through the dialog, then undo', async () => {
  const { docMove } = setup()
  await screen.findByText('Q1 plan')
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select q1.md' }))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select logo.png' }))
  expect(screen.getByText('2 selected')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Move…' }))
  const dlg = await screen.findByRole('dialog', { name: 'Move' })
  expect(within(dlg).getByText('Move 2 items')).toBeInTheDocument()
  expect(within(dlg).getByText('Q1 plan.md, logo.png')).toBeInTheDocument()
  await userEvent.click(await within(dlg).findByRole('treeitem', { name: /finance/ }))
  expect(within(dlg).getByText(`${DOCS_PLACE_LABEL} › finance`)).toBeInTheDocument()
  await userEvent.click(within(dlg).getByRole('button', { name: 'Move' }))
  expect(docMove).toHaveBeenCalledWith([`${R}/q1.md`, `${R}/logo.png`], `${R}/finance`)
  expect(await screen.findByText(/2 items moved to finance/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(docMove).toHaveBeenCalledWith([`${R}/finance/q1.md`], R))
  expect(docMove).toHaveBeenCalledWith([`${R}/finance/logo.png`], R)
})

test('dropping a row on a tree folder moves it', async () => {
  const { docMove } = setup()
  await screen.findByText('Q1 plan')
  const target = await screen.findByRole('treeitem', { name: /finance/ })
  fireEvent.dragStart(row('Q1 plan'), { dataTransfer: { setData() {}, setDragImage() {}, effectAllowed: '' } })
  fireEvent.dragOver(target, { dataTransfer: { dropEffect: '' } })
  expect(target).toHaveClass('is-drop')
  expect(target).toHaveTextContent('1 item → finance')
  fireEvent.drop(target, { dataTransfer: {} })
  await waitFor(() => expect(docMove).toHaveBeenCalledWith([`${R}/q1.md`], `${R}/finance`))
})

test('row menu: the design items, favourite toggles and shows up under Favorites', async () => {
  const { docSetFavorite } = setup()
  await screen.findByText('Q1 plan')
  await userEvent.click(within(row('Q1 plan')).getByRole('button', { name: 'More' }))
  const menu = screen.getByRole('menu')
  expect(within(menu).getAllByRole('menuitem').map((m) => m.querySelector('.dc-menu-label')?.textContent)).toEqual([
    'Open',
    'Open in a new tab',
    'Rename',
    'Move…',
    'Add to favorites',
    'Show in Finder',
    'Copy path',
    'Delete'
  ])
  await userEvent.click(within(menu).getByText('Add to favorites'))
  expect(docSetFavorite).toHaveBeenCalledWith(`${R}/q1.md`, true)
  expect(await screen.findByText('Favorites')).toBeInTheDocument()
})

test('folder menu offers Open as root; Escape closes the menu', async () => {
  setup()
  await screen.findByText('Q1 plan')
  fireEvent.contextMenu(row('finance'))
  expect(within(screen.getByRole('menu')).getByText('Open as root')).toBeInTheDocument()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
})

test('Show hidden files refetches with hidden files; the grid view is remembered', async () => {
  const { docsList } = setup()
  await screen.findByText('Q1 plan')
  await userEvent.click(screen.getByRole('switch', { name: 'Show hidden files' }))
  await waitFor(() => expect(docsList).toHaveBeenLastCalledWith(R, true))
  await userEvent.click(screen.getByRole('button', { name: 'Grid' }))
  expect(screen.getByRole('listbox', { name: 'Items' })).toBeInTheDocument()
  expect(JSON.parse(window.localStorage.getItem('nisso.docs.v1')!)).toMatchObject({ view: 'grid', showHidden: true, place: R })
})

test('the 5000 limit and listing errors are shown', async () => {
  setup({ docsList: vi.fn(async () => ({ entries: [d(R, 'a.md')], truncated: true })) })
  expect(await screen.findByText('Only the first 5000 items are shown.')).toBeInTheDocument()
})

test('a listing error is a muted line', async () => {
  setup({ docsList: vi.fn(async () => ({ entries: [], error: 'No access.' })) })
  expect(await screen.findByText('No access.')).toBeInTheDocument()
})

test('reveal opens the file here, with its folder behind it, once', async () => {
  const consumeReveal = vi.fn()
  const { docsList, open } = setup({}, { reveal: { path: `${R}/acme/logo.png`, n: 1 }, consumeReveal })
  await waitFor(() => expect(window.nisso.fsRead).toHaveBeenCalledWith(`${R}/acme/logo.png`))
  await waitFor(() => expect(docsList).toHaveBeenCalledWith(`${R}/acme`, false))
  expect(consumeReveal).toHaveBeenCalledTimes(1)
  expect(open).not.toHaveBeenCalled()
})

test('reveal of a file outside every place still opens it here', async () => {
  setup({}, { reveal: { path: '/elsewhere/x.md', n: 1 } })
  await waitFor(() => expect(window.nisso.fsRead).toHaveBeenCalledWith('/elsewhere/x.md'))
})

test('+ New folder names the folder inline', async () => {
  setup()
  await screen.findByText('Q1 plan')
  await userEvent.click(screen.getByRole('button', { name: '+ New folder' }))
  const input = screen.getByRole('textbox', { name: 'New folder name' })
  await userEvent.clear(input)
  await userEvent.type(input, 'research{Enter}')
  expect(window.nisso.docMkdir).toHaveBeenCalledWith(R, 'research')
})

test('on the phone: no checkboxes; a long press on a row opens its menu', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    setup()
    await screen.findByText('Q1 plan')
    expect(screen.queryByRole('checkbox')).toBeNull()
    // The phone's own buttons, not the desktop's.
    expect(screen.getByRole('button', { name: 'New document' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ New document' })).toBeNull()
    // A short touch is a tap.
    fireEvent.touchStart(row('Q1 plan'), { touches: [{ clientX: 10, clientY: 10 }] })
    fireEvent.touchEnd(row('Q1 plan'))
    act(() => void vi.advanceTimersByTime(600))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.touchStart(row('Q1 plan'), { touches: [{ clientX: 10, clientY: 10 }] })
    act(() => void vi.advanceTimersByTime(500))
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((m) => m.textContent ?? '')
    for (const want of ['Rename', 'Move', 'Add to favorites', 'Share with a bot', 'Delete']) expect(items.some((t) => t.includes(want))).toBe(true)
    expect(items.some((t) => t.includes('Show in Finder'))).toBe(false)
  } finally {
    vi.useRealTimers()
    delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  }
})

test('search filters file names under the current place', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    setup({ searchFiles: vi.fn(async () => [{ path: `${R}/acme/x.md`, name: 'x.md' }, { path: '/elsewhere/y.md', name: 'y.md' }]) })
    await screen.findByText('Q1 plan')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search documents' }), { target: { value: 'x' } })
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    expect(await screen.findByText('x.md')).toBeInTheDocument()
    expect(screen.queryByText('y.md')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test('on the phone: places as chips, and the search narrows the open folder by name or title', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  try {
    setup()
    await waitFor(() => expect(row('logo')).toBeDefined())
    expect(screen.getByRole('button', { name: 'Home' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'q1 PL' } })
    expect(row('Q1 plan')).toBeDefined()
    expect(row('logo')).toBeUndefined()
    expect(window.nisso.searchFiles).not.toHaveBeenCalled()
  } finally {
    delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  }
})

describe('on the phone', () => {
  beforeEach(() => void ((window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true))
  afterEach(() => void delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__)

  test('a Markdown file opens the document screen; new document, new folder and rename are there', async () => {
    const onOpenDoc = vi.fn()
    const open = setup({}, {}, { onOpenDoc })
    fireEvent.click(await screen.findByText('Q1 plan'))
    expect(onOpenDoc).toHaveBeenCalledWith(`${R}/q1.md`)
    // Other files still open in the sheet.
    fireEvent.click(screen.getByText('logo'))
    expect(open.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file', path: `${R}/logo.png` }), expect.anything())
    fireEvent.click(screen.getByRole('button', { name: /New document/ }))
    await waitFor(() => expect(onOpenDoc).toHaveBeenLastCalledWith(`${R}/untitled-document.md`))
    fireEvent.click(screen.getByRole('button', { name: /New folder/ }))
    expect(screen.getByRole('textbox', { name: 'New folder name' })).toBeInTheDocument()
    fireEvent.click(within(row('Q1 plan')).getByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: /Rename/ })).toBeInTheDocument()
  })

  test('delete asks, names the Trash, and only then deletes', async () => {
    setup()
    await screen.findByText('Q1 plan')
    fireEvent.click(within(row('Q1 plan')).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete/ }))
    const ask = screen.getByRole('alertdialog')
    expect(ask).toHaveTextContent("Delete q1.md? It goes to the Mac's Trash")
    expect(window.nisso.docTrash).not.toHaveBeenCalled()
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(window.nisso.docTrash).toHaveBeenCalledWith([`${R}/q1.md`]))
  })

  test('outside the document folders a row offers no favourite and no share (the Mac would refuse them)', async () => {
    setup({
      docsPlaces: vi.fn(async () => [
        { label: 'DEV', path: '/h/DEV', docs: false },
        { label: DOCS_PLACE_LABEL, path: R, docs: true },
        { label: 'Home', path: '/h', docs: false }
      ])
    } as unknown as Partial<NissoApi>)
    await screen.findByText('Q1 plan')
    fireEvent.click(within(row('Q1 plan')).getByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: /Add to favorites/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Share with a bot/ })).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'DEV' }))
    await waitFor(() => expect(row('readme')).toBeDefined())
    fireEvent.click(within(row('readme')).getByRole('button', { name: 'More' }))
    const items = screen.getAllByRole('menuitem').map((m) => m.textContent ?? '')
    expect(items.some((t) => t.includes('Rename'))).toBe(true)
    expect(items.some((t) => /favorites/.test(t))).toBe(false)
    expect(items.some((t) => t.includes('Share with a bot'))).toBe(false)
  })

  test('move, favourite and share from the row menu', async () => {
    const { docMove, docSetFavorite } = setup()
    await screen.findByText('Q1 plan')
    const more = () => fireEvent.click(within(row('Q1 plan')).getByRole('button', { name: 'More' }))
    more()
    fireEvent.click(screen.getByRole('menuitem', { name: /Move/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'acme' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move here' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Move here' }))
    await waitFor(() => expect(docMove).toHaveBeenCalledWith([`${R}/q1.md`], `${R}/acme`))
    more()
    fireEvent.click(screen.getByRole('menuitem', { name: /Add to favorites/ }))
    await waitFor(() => expect(docSetFavorite).toHaveBeenCalledWith(`${R}/q1.md`, true))
    more()
    fireEvent.click(screen.getByRole('menuitem', { name: /Share with a bot/ }))
    expect(screen.getByText('Which bot should work on it?')).toBeInTheDocument()
  })
})
