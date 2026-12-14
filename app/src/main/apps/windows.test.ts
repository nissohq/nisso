// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { allowAppNavigation, appUrlFromArgv, createAppLinkRouter, createAppWindows, gonePage, goneText, type AppWinLike } from './windows'
import { parseAppUrl } from '../../shared/apps'
import { IDENTITY } from '../../shared/identity'

function fakeWin() {
  const handlers: Record<string, (...a: never[]) => void> = {}
  let openHandler: (d: { url: string }) => { action: 'deny' } = () => ({ action: 'deny' })
  const win = {
    loadURL: vi.fn(),
    destroyed: false,
    isDestroyed() { return this.destroyed },
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    setTitle: vi.fn(),
    on: vi.fn((ev: string, cb: never) => { handlers[ev] = cb }),
    webContents: {
      setWindowOpenHandler: vi.fn((cb: typeof openHandler) => { openHandler = cb }),
      on: vi.fn((ev: string, cb: never) => { handlers[ev] = cb })
    }
  }
  return { win: win as unknown as AppWinLike & typeof win, handlers, open: (u: string) => openHandler({ url: u }) }
}

function setup(apps: Record<string, string> = { demo: 'Demo' }) {
  const wins: ReturnType<typeof fakeWin>[] = []
  const create = vi.fn(() => { const w = fakeWin(); wins.push(w); return w.win })
  const openExternal = vi.fn()
  const w = createAppWindows({
    create,
    find: (s) => (apps[s] ? { title: apps[s] } : null),
    urlFor: (s, v) => `http://127.0.0.1:9782/apps/${s}/${v ? `v${v}/` : ''}`,
    openExternal
  })
  return { w, wins, create, openExternal }
}

describe('parseAppUrl', () => {
  it(`parses ${IDENTITY.scheme}://apps/<slug>[/v<n>]`, () => {
    expect(parseAppUrl(`${IDENTITY.scheme}://apps/demo`)).toEqual({ slug: 'demo' })
    expect(parseAppUrl(`${IDENTITY.scheme}://apps/demo/`)).toEqual({ slug: 'demo' })
    expect(parseAppUrl(`${IDENTITY.scheme}://apps/demo/v3`)).toEqual({ slug: 'demo', version: 3 })
  })
  it('rejects anything else', () => {
    for (const u of ['http://apps/demo', `${IDENTITY.scheme}://other/demo`, `${IDENTITY.scheme}://apps/`, `${IDENTITY.scheme}://apps/De Mo`, `${IDENTITY.scheme}://apps/demo/x`, 'nonsense', `${IDENTITY.scheme}://apps/demo/v0`]) expect(parseAppUrl(u), u).toBeNull()
  })
})

describe('app windows', () => {
  it('a window reused after the gone state still has the navigation guards', () => {
    const apps: Record<string, string> = {}
    const { w, wins, openExternal } = setup(apps)
    w.open('demo')
    expect(wins[0].win.loadURL).toHaveBeenCalledWith(gonePage())
    apps.demo = 'Demo'
    w.open('demo')
    expect(wins[0].win.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:9782/apps/demo/')
    const e = { preventDefault: vi.fn() }
    ;(wins[0].handlers['will-navigate'] as unknown as (e: unknown, u: string) => void)(e, 'https://evil.example/')
    expect(e.preventDefault).toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledWith('https://evil.example/')
    expect(wins[0].open('https://x.example/')).toEqual({ action: 'deny' })
  })

  it('opens a sandboxed window per app in its own partition, titled after the app', () => {
    const { w, create, wins } = setup()
    w.open('demo')
    expect(create).toHaveBeenCalledWith({ title: 'Demo', partition: 'persist:published-app-demo' })
    expect(wins[0].win.loadURL).toHaveBeenCalledWith('http://127.0.0.1:9782/apps/demo/')
  })

  it('a second open focuses the same window (and moves to another version)', () => {
    const { w, create, wins } = setup()
    w.open('demo')
    w.open('demo', 2)
    expect(create).toHaveBeenCalledTimes(1)
    expect(wins[0].win.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:9782/apps/demo/v2/')
    expect(wins[0].win.focus).toHaveBeenCalledTimes(2)
  })

  it('reopens after the window was closed', () => {
    const { w, create, wins } = setup()
    w.open('demo')
    ;(wins[0].handlers.closed as () => void)()
    w.open('demo')
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('a deleted app shows the friendly page, not an empty one', () => {
    const { w, wins } = setup({})
    w.open('gone')
    const url = String(wins[0].win.loadURL.mock.calls[0][0])
    expect(url.startsWith('data:text/html')).toBe(true)
    expect(decodeURIComponent(url)).toContain(goneText())
    expect(gonePage()).toContain('data:text/html')
  })

  it('navigation inside the app stays, everything else is blocked and external links open in the browser', () => {
    const { w, wins, openExternal } = setup()
    w.open('demo')
    const nav = wins[0].handlers['will-navigate'] as unknown as (e: { preventDefault(): void }, u: string) => void
    const inside = { preventDefault: vi.fn() }
    nav(inside, 'http://127.0.0.1:9782/apps/demo/page.html')
    expect(inside.preventDefault).not.toHaveBeenCalled()
    const other = { preventDefault: vi.fn() }
    nav(other, 'https://example.com/x')
    expect(other.preventDefault).toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledWith('https://example.com/x')
    const sibling = { preventDefault: vi.fn() }
    nav(sibling, 'http://127.0.0.1:9782/apps/other/')
    expect(sibling.preventDefault).toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledTimes(1)
    const file = { preventDefault: vi.fn() }
    nav(file, 'file:///etc/passwd')
    expect(file.preventDefault).toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('window.open is always denied; http(s) goes to the browser', () => {
    const { w, wins, openExternal } = setup()
    w.open('demo')
    expect(wins[0].open('https://example.com')).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledWith('https://example.com')
    wins[0].open('javascript:alert(1)')
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('openUrl handles only urls of the app', () => {
    const { w, create } = setup()
    expect(w.openUrl(`${IDENTITY.scheme}://apps/demo/v2`)).toBe(true)
    expect(w.openUrl('https://x')).toBe(false)
    expect(create).toHaveBeenCalledTimes(1)
  })
})

describe('allowAppNavigation', () => {
  it('same origin and same app path only', () => {
    const base = 'http://127.0.0.1:9782/apps/demo/'
    expect(allowAppNavigation('http://127.0.0.1:9782/apps/demo/a/b?x=1', base)).toBe(true)
    expect(allowAppNavigation('http://127.0.0.1:9782/apps/demo/v1/', base)).toBe(true)
    expect(allowAppNavigation('http://127.0.0.1:9782/apps/demox/', base)).toBe(false)
    expect(allowAppNavigation('http://127.0.0.1:9781/apps/demo/', base)).toBe(false)
    expect(allowAppNavigation('http://localhost:9782/apps/demo/', base)).toBe(false)
  })
})

describe('protocol routing', () => {
  it('finds the url in argv', () => {
    expect(appUrlFromArgv(['/App', '--x', `${IDENTITY.scheme}://apps/demo`])).toBe(`${IDENTITY.scheme}://apps/demo`)
    expect(appUrlFromArgv(['/App'])).toBeNull()
  })

  it('a url before ready is queued, replayed once, and marks the launch pending', () => {
    const open = vi.fn(() => true)
    const r = createAppLinkRouter(open)
    expect(r.pending()).toBe(false)
    r.handle(`${IDENTITY.scheme}://apps/demo`)
    expect(r.pending()).toBe(true)
    expect(open).not.toHaveBeenCalled()
    r.ready()
    expect(open).toHaveBeenCalledWith(`${IDENTITY.scheme}://apps/demo`)
    expect(r.pending()).toBe(false)
    r.handle(`${IDENTITY.scheme}://apps/other`)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('ignores foreign urls', () => {
    const open = vi.fn(() => true)
    const r = createAppLinkRouter(open)
    r.handle('https://x')
    r.ready()
    expect(open).not.toHaveBeenCalled()
  })
})
