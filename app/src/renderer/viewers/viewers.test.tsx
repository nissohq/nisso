import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import type { FileContent } from '../../shared/files'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { FileViewer, formatSize } from './FileViewer'
import { resolvePath } from './paths'
import { frameable, UrlView } from './UrlView'

// Highlighting and pdf.js load lazily in the app; here they never finish (plain fallbacks stay).
vi.mock('./highlight', () => ({ highlight: () => new Promise(() => {}) }))
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => {}), destroy() {} }) }))

function host(): PaneHost {
  return { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
}

function mockApi(files: Record<string, Partial<FileContent>>) {
  const api = {
    fsRead: vi.fn(async (path: string) => ({ path, mime: 'text/plain', size: 0, kind: 'binary', ...files[path] })),
    revealInFinder: vi.fn(async () => {}),
    openExternalPath: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {})
  }
  window.nisso = api as unknown as NissoApi
  return api
}

function wrap(ui: ReactNode, h: PaneHost = host()) {
  return render(<PaneHostProvider value={h}>{ui}</PaneHostProvider>)
}

const PNG = 'data:image/png;base64,iVBORw0KGgo='

test('FileViewer picks viewer by kind', async () => {
  mockApi({
    '/r/a.ts': { kind: 'text', text: 'const a = 1\nconst b = 2', language: 'typescript', size: 24 },
    '/r/b.md': { kind: 'markdown', text: '# Title\n\ntext', size: 14 },
    '/r/c.png': { kind: 'image', dataUrl: PNG, mime: 'image/png', size: 10 },
    '/r/d.pdf': { kind: 'pdf', dataUrl: 'data:application/pdf;base64,JVBERg==', size: 10 }
  })
  const code = wrap(<FileViewer path="/r/a.ts" />)
  expect(await screen.findByTestId('code-view')).toHaveTextContent('const a = 1')
  expect(screen.getByText('a.ts')).toBeInTheDocument()
  code.unmount()

  const md = wrap(<FileViewer path="/r/b.md" />)
  expect(await screen.findByRole('heading', { name: 'Title' })).toBeInTheDocument()
  md.unmount()

  const img = wrap(<FileViewer path="/r/c.png" />)
  expect(await screen.findByRole('img', { name: 'c.png' })).toHaveAttribute('src', PNG)
  img.unmount()

  wrap(<FileViewer path="/r/d.pdf" />)
  expect(await screen.findByTestId('pdf-view')).toBeInTheDocument()
})

test('binary shows unsupported message with open button', async () => {
  const api = mockApi({ '/r/x.bin': { kind: 'binary', size: 2048 } })
  wrap(<FileViewer path="/r/x.bin" />)
  expect(await screen.findByText('Unsupported file type. Open it in the default app?')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open' }))
  expect(api.openExternalPath).toHaveBeenCalledWith('/r/x.bin')
})

test('binary open shows the refusal from main', async () => {
  const api = mockApi({ '/r/run.sh': { kind: 'binary', size: 10 } })
  api.openExternalPath.mockRejectedValueOnce(
    new Error("Error invoking remote method 'nisso:openExternalPath': Error: I do not open an executable file directly, use Open in Finder.")
  )
  wrap(<FileViewer path="/r/run.sh" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Open' }))
  expect(await screen.findByText('I do not open an executable file directly, use Open in Finder.')).toBeInTheDocument()
})

test('truncated text shows notice', async () => {
  mockApi({ '/r/big.log': { kind: 'text', text: 'sor', truncated: true, size: 3 * 1024 * 1024, language: 'text' } })
  wrap(<FileViewer path="/r/big.log" />)
  expect(await screen.findByText('Only the first 2 MB is shown.')).toBeInTheDocument()
  expect(screen.getByText('3 MB')).toBeInTheDocument()
})

test('header shows size, reveals in Finder and copies the path', async () => {
  const api = mockApi({ '/r/a.ts': { kind: 'text', text: 'x', size: 12697, language: 'typescript' } })
  wrap(<FileViewer path="/r/a.ts" />)
  expect(await screen.findByText('12.4 KB')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Show in Finder' }))
  expect(api.revealInFinder).toHaveBeenCalledWith('/r/a.ts')
  await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
  expect(api.copyText).toHaveBeenCalledWith('/r/a.ts')
})

test('error text is shown instead of a viewer', async () => {
  mockApi({ '/u/.env': { kind: 'binary', error: 'This file may contain sensitive data, so I will not open it.' } })
  wrap(<FileViewer path="/u/.env" />)
  expect(await screen.findByText('This file may contain sensitive data, so I will not open it.')).toBeInTheDocument()
  expect(screen.queryByText('Unsupported file type. Open it in the default app?')).toBeNull()
})

test('image that fails to decode (HEIC) falls back to the binary view', async () => {
  mockApi({ '/r/p.heic': { kind: 'image', dataUrl: 'data:image/heic;base64,AAAA', mime: 'image/heic', size: 10 } })
  wrap(<FileViewer path="/r/p.heic" />)
  fireEvent.error(await screen.findByRole('img', { name: 'p.heic' }))
  expect(await screen.findByText('Unsupported file type. Open it in the default app?')).toBeInTheDocument()
})

test('markdown: relative images load from the file folder, local links open file tabs, local urls open a url tab, public urls the browser', async () => {
  const api = mockApi({
    '/r/docs/a.md': { kind: 'markdown', text: '![figure](img/x.png)\n\n[other](../b.md) [web](https://example.com) [old](http://example.com/x) [local](http://localhost:5173/) [file](file:///r/c.md)', size: 10 },
    '/r/docs/img/x.png': { kind: 'image', dataUrl: PNG, mime: 'image/png', size: 10 }
  })
  const h = host()
  wrap(<FileViewer path="/r/docs/a.md" />, h)
  expect(await screen.findByRole('img', { name: 'figure' })).toHaveAttribute('src', PNG)
  expect(api.fsRead).toHaveBeenCalledWith('/r/docs/img/x.png')
  await userEvent.click(screen.getByText('other'))
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/r/b.md', title: 'b.md' }, { newColumn: false })
  await userEvent.click(screen.getByText('web'))
  expect(api.openExternal).toHaveBeenCalledWith('https://example.com')
  await userEvent.click(screen.getByText('old'))
  expect(api.openExternal).toHaveBeenCalledWith('http://example.com/x')
  await userEvent.click(screen.getByText('local'))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'url', url: 'http://localhost:5173/', title: 'localhost:5173' }, { newColumn: false })
  await userEvent.click(screen.getByText('file'))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'file', path: '/r/c.md', title: 'c.md' }, { newColumn: false })
})

test('markdown images: only paths with an image extension are read', async () => {
  const api = mockApi({
    '/r/docs/a.md': { kind: 'markdown', text: '![note](notes.md)\n\n![secret](../.env)\n\n![figure](x.PNG)', size: 10 },
    '/r/docs/x.PNG': { kind: 'image', dataUrl: PNG, mime: 'image/png', size: 10 }
  })
  wrap(<FileViewer path="/r/docs/a.md" />)
  expect(await screen.findByRole('img', { name: 'figure' })).toHaveAttribute('src', PNG)
  expect(api.fsRead).toHaveBeenCalledWith('/r/docs/x.PNG')
  expect(api.fsRead).not.toHaveBeenCalledWith('/r/docs/notes.md')
  expect(api.fsRead).not.toHaveBeenCalledWith('/r/.env')
  expect(screen.getByText('note')).toBeInTheDocument()
})

test('iframe sandbox omits allow-top-navigation and allow-popups', () => {
  mockApi({})
  const { container } = render(<UrlView url="http://127.0.0.1:9119/" />)
  const frame = container.querySelector('iframe')!
  expect(frame).not.toBeNull()
  const sandbox = frame.getAttribute('sandbox')!
  expect(sandbox.split(/\s+/).sort()).toEqual(['allow-forms', 'allow-same-origin', 'allow-scripts'])
  expect(sandbox).not.toMatch(/allow-top-navigation|allow-popups/)
  expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument()
})

test('a non-local URL shows a notice and a button, and never opens the browser on its own', async () => {
  const api = mockApi({})
  const { container, unmount } = render(<UrlView url="https://example.com/x" />)
  expect(container.querySelector('iframe')).toBeNull()
  expect(screen.getByText('This address does not open inside the app.')).toBeInTheDocument()
  await act(async () => {})
  expect(api.openExternal).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Open in browser' }))
  expect(api.openExternal).toHaveBeenCalledWith('https://example.com/x')
  unmount()
  for (const bad of ['http://example.com/x', 'file:///etc/passwd', 'javascript:alert(1)', 'http://localhost.evil.com/', 'https://127.0.0.1.evil.com/']) {
    const v = render(<UrlView url={bad} />)
    expect(v.container.querySelector('iframe')).toBeNull()
    v.unmount()
  }
  expect(api.openExternal).toHaveBeenCalledTimes(1)
})

test('frameable follows PANE_URL: only localhost / 127.0.0.1 / https localhost', () => {
  expect(frameable('http://localhost:5173/')).toBe(true)
  expect(frameable('http://127.0.0.1:9119/x?y#z')).toBe(true)
  expect(frameable('https://localhost:8443/')).toBe(true)
  expect(frameable('https://example.com/')).toBe(false)
  expect(frameable('https://127.0.0.1.nip.io/')).toBe(false)
  expect(frameable('http://localhost.evil.com/')).toBe(false)
  expect(frameable(window.location.origin + '/')).toBe(false)
})

test('formatSize uses Hungarian number format', () => {
  expect(formatSize(512)).toBe('512 B')
  expect(formatSize(12697)).toBe('12.4 KB')
  expect(formatSize(3 * 1024 * 1024)).toBe('3 MB')
})

test('resolvePath resolves relative, absolute and file: targets', () => {
  expect(resolvePath('/r/docs', 'img/x.png')).toBe('/r/docs/img/x.png')
  expect(resolvePath('/r/docs', './../b.md')).toBe('/r/b.md')
  expect(resolvePath('/r/docs', '/abs/c.md')).toBe('/abs/c.md')
  expect(resolvePath('/r/docs', 'file:///abs/d%20e.md')).toBe('/abs/d e.md')
  expect(resolvePath('/r/docs', 'a%20b.md#szakasz')).toBe('/r/docs/a b.md')
})

describe('on mobile', () => {
  beforeEach(() => { (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true })
  afterEach(() => { delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ })

  test('FileViewer shows "Only on the Mac" instead of the Finder/external buttons and never calls openExternalPath or revealInFinder', async () => {
    const api = mockApi({ '/r/a.ts': { kind: 'text', text: 'x', size: 12, language: 'typescript' }, '/r/x.bin': {} })
    const a = wrap(<FileViewer path="/r/a.ts" />)
    await screen.findByText('12 B')
    expect(screen.queryByRole('button', { name: 'Show in Finder' })).toBeNull()
    const reveal = screen.getByRole('button', { name: 'Mac only' })
    expect(reveal).toBeDisabled()
    expect(reveal).toHaveAttribute('title', 'Mac only')
    await userEvent.click(reveal)
    a.unmount()
    wrap(<FileViewer path="/r/x.bin" />)
    await screen.findByText(/cannot be displayed|open/i)
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Mac only' }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true)
    expect(api.revealInFinder).not.toHaveBeenCalled()
    expect(api.openExternalPath).not.toHaveBeenCalled()
  })
})
