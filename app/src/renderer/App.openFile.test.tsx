import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../shared/ipc'
import { App } from './App'
import { useNav } from './shell/Nav'

// Home is replaced by two buttons that call the real App nav's openFile (no page calls it yet).
vi.mock('./pages/Home', () => ({
  Home: () => {
    const nav = useNav()
    return (
      <>
        <button type="button" onClick={() => nav.openFile('/dev/app/index.ts')}>inside</button>
        <button type="button" onClick={() => nav.openFile('/elsewhere/x.md')}>outside</button>
      </>
    )
  }
}))
vi.mock('./viewers/highlight', () => ({ highlight: () => new Promise(() => {}) }))

const TREE: Record<string, { name: string; path: string; isDir: boolean; hidden: boolean }[]> = {
  '/dev': [{ name: 'app', path: '/dev/app', isDir: true, hidden: false }, { name: 'z.md', path: '/dev/z.md', isDir: false, hidden: false }],
  '/dev/app': [{ name: 'index.ts', path: '/dev/app/index.ts', isDir: false, hidden: false }]
}

function mock() {
  window.nisso = {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    sessions: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    docsPlaces: vi.fn(async () => [{ label: 'DEV', path: '/dev' }]),
    docsList: vi.fn(async () => ({ entries: [] })),
    docsPrefs: vi.fn(async () => ({ favorites: [] })),
    bots: vi.fn(async () => []),
    fsList: vi.fn(async (path: string) => ({ entries: TREE[path] ?? [] })),
    fsRead: vi.fn(async (path: string) => ({ path, kind: 'text', mime: 'text/plain', size: 1, text: 'x', language: 'typescript' })),
    revealInFinder: vi.fn(async () => {}),
    copyText: vi.fn(async () => {})
  } as unknown as NissoApi
}

beforeEach(() => {
  localStorage.clear()
})

test('openFile opens the file on the Documents page, not in a tab', async () => {
  mock()
  render(<App />)
  await userEvent.click(await screen.findByRole('button', { name: 'inside' }))
  await waitFor(() => expect(screen.getByRole('navigation', { name: 'Path' })).toHaveTextContent('index.ts'))
  expect(screen.queryByRole('tab', { name: 'index.ts' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Documents', current: 'page' })).toBeInTheDocument()
})

test('openFile of a path outside every place still opens there', async () => {
  mock()
  render(<App />)
  await userEvent.click(await screen.findByRole('button', { name: 'outside' }))
  await waitFor(() => expect(screen.getByRole('navigation', { name: 'Path' })).toHaveTextContent('x.md'))
  expect(screen.queryByRole('tab', { name: 'x.md' })).toBeNull()
})
