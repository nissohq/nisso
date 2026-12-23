// @vitest-environment node
import { VPS_VIEW } from '../../shared/vps-view'
import { describe, expect, it, vi } from 'vitest'
import type { Peer } from '../../shared/homebase'
import { makeSelfSigned } from '../../core/vps/selfsigned'
import { GUEST_STRIP_HEIGHT, guestPage, guestView, NEEDS_PAIRING_URL, pinVerifyProc, type GuestViewLike } from './guest-window'

const HOME: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'anna-home.tail1.ts.net', url: 'https://anna-home.tail1.ts.net' }

function fakes() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handlers: Record<string, (...a: any[]) => void> = {}
  let openHandler: ((d: { url: string }) => { action: string }) | null = null
  const view: GuestViewLike = {
    webContents: {
      loadURL: vi.fn(async () => undefined),
      on: ((ev: string, cb: (typeof handlers)[string]) => void (handlers[ev] = cb)) as GuestViewLike['webContents']['on'],
      send: vi.fn(),
      focus: vi.fn(),
      setWindowOpenHandler: vi.fn((h) => void (openHandler = h))
    },
    setBounds: vi.fn()
  }
  const children = new Set<unknown>()
  let resize: () => void = () => undefined
  const win = {
    contentView: { addChildView: vi.fn((v: unknown) => void children.add(v)), removeChildView: vi.fn((v: unknown) => void children.delete(v)) },
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on: vi.fn((_ev: 'resize', cb: () => void) => void (resize = cb))
  }
  const createView = vi.fn(() => view)
  const openExternal = vi.fn(async () => undefined)
  return { view, win, children, createView, openExternal, handlers, open: (url: string) => openHandler!({ url }), resize: () => resize() }
}

describe('guest window', () => {
  it('loads the home mobile page in a sandboxed view below the strip', () => {
    const f = fakes()
    const g = guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal }, HOME)!
    g.show()
    expect(f.createView).toHaveBeenCalledWith({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, partition: 'persist:homebase-guest' }, null)
    expect(f.view.webContents.loadURL).toHaveBeenCalledWith('https://anna-home.tail1.ts.net/mobile.html')
    expect(f.view.setBounds).toHaveBeenCalledWith({ x: 0, y: GUEST_STRIP_HEIGHT, width: 1200, height: 800 - GUEST_STRIP_HEIGHT })
    expect(f.children.has(f.view)).toBe(true)
    g.hide()
    expect(f.children.has(f.view)).toBe(false)
    expect(g.visible()).toBe(false)
  })

  it('beside the sidebar: from the top, to its right, also after a resize', () => {
    const f = fakes()
    const g = guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal }, HOME)!
    g.show(260)
    expect(f.view.setBounds).toHaveBeenLastCalledWith({ x: 260, y: 0, width: 940, height: 800 })
    f.resize()
    expect(f.view.setBounds).toHaveBeenLastCalledWith({ x: 260, y: 0, width: 940, height: 800 })
    g.show()
    expect(f.view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: GUEST_STRIP_HEIGHT, width: 1200, height: 800 - GUEST_STRIP_HEIGHT })
  })

  it('navigation stays on the home origin', () => {
    const f = fakes()
    guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal }, HOME)!.show()
    for (const ev of ['will-navigate', 'will-redirect']) {
      const ok = { preventDefault: vi.fn() }
      f.handlers[ev](ok, 'https://anna-home.tail1.ts.net/#/inbox')
      expect(ok.preventDefault).not.toHaveBeenCalled()
      const bad = { preventDefault: vi.fn() }
      f.handlers[ev](bad, 'https://evil.example/')
      expect(bad.preventDefault).toHaveBeenCalled()
      const sneaky = { preventDefault: vi.fn() }
      f.handlers[ev](sneaky, 'http://anna-home.tail1.ts.net/')
      expect(sneaky.preventDefault).toHaveBeenCalled()
    }
    expect(f.open('https://evil.example/')).toEqual({ action: 'deny' })
    expect(f.openExternal).toHaveBeenCalledWith('https://evil.example/')
    expect(f.open('javascript:alert(1)')).toEqual({ action: 'deny' })
    expect(f.openExternal).toHaveBeenCalledTimes(1)
  })

  it('an https VPS pairs its own view: the page asks, the Mac fetches a code and loads the pair page (§8.5)', async () => {
    const f = fakes()
    const vps: Peer = { id: 'v', kind: 'vps', name: 'VPS', transport: 'https', url: 'https://203.0.113.7', address: { kind: 'ip', host: '203.0.113.7', port: 443 } }
    const pairUrl = vi.fn(async () => 'https://203.0.113.7/pair#code=ABCD-EFGH')
    let now = 1_000_000
    guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal, pairUrl, viewName: () => 'Anna Mac (view)', now: () => now }, vps)!.show()
    expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/desktop.html')
    expect(pairUrl).not.toHaveBeenCalled()
    const e = { preventDefault: vi.fn() }
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(e.preventDefault).toHaveBeenCalled()
    await vi.waitFor(() => expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/desktop.html?pair=1000000#code=ABCD-EFGH&kind=view&name=Anna%20Mac%20(view)'))
    // A page that keeps asking does not make a code each time.
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(pairUrl).toHaveBeenCalledTimes(1)
    now += 20_000
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(pairUrl).toHaveBeenCalledTimes(2)
  })

  const VPS: Peer = { id: 'v', kind: 'vps', name: 'VPS', transport: 'https', url: 'https://203.0.113.7', address: { kind: 'ip', host: '203.0.113.7', port: 443 } }
  const desk = () => {
    const f = fakes()
    let ready = () => undefined as void
    let now = 1_000_000
    const createView = vi.fn((_p: unknown, h: { ready(): void } | null) => ((ready = () => h!.ready()), f.view))
    const g = guestView({ win: f.win, createView, openExternal: f.openExternal, pairUrl: async () => 'https://203.0.113.7/pair#code=A', now: () => now }, VPS)!
    return { f, g, ready: () => ready(), later: (ms: number) => void (now += ms) }
  }

  it('the desktop page of an https VPS takes the whole window, once it has drawn something', () => {
    const { f, g, ready } = desk()
    g.show(260)
    expect(f.children.size).toBe(0)
    expect(g.send('x', 1)).toBe(false)
    ready()
    expect(f.children.has(f.view)).toBe(true)
    expect(f.view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1200, height: 800 })
    expect(g.send('x', 1)).toBe(true)
    expect(f.view.webContents.send).toHaveBeenCalledWith('x', 1)
    g.hide()
    expect(f.children.size).toBe(0)
    expect(g.send('x', 1)).toBe(false)
    // Kept: it is there at once the next time, and is not loaded again.
    g.show(260)
    expect(f.children.has(f.view)).toBe(true)
    expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(1)
  })

  it('an item picked before the page is there opens once it is on screen, once', () => {
    const { f, g, ready } = desk()
    const opened = () => vi.mocked(f.view.webContents.send).mock.calls.filter((c: unknown[]) => c[0] === VPS_VIEW.open).map((c: unknown[]) => c[1])
    g.open('ask:1')
    g.show(260)
    expect(opened()).toEqual([])
    ready()
    expect(opened()).toEqual(['ask:1'])
    g.hide()
    g.show(260)
    expect(opened()).toEqual(['ask:1'])
    g.open('ask:2')
    expect(opened()).toEqual(['ask:1', 'ask:2'])
  })

  it('a replaced server: its page loads again, and is off the screen until it has drawn something', () => {
    const { f, g, ready } = desk()
    g.reload()
    expect(f.view.webContents.loadURL).not.toHaveBeenCalled()
    g.show(260)
    ready()
    g.reload()
    expect(f.children.size).toBe(0)
    expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(2)
    ready()
    expect(f.children.has(f.view)).toBe(true)
  })

  it('hidden before it was ready: it does not come up over the Mac', () => {
    const { f, g, ready } = desk()
    g.show(260)
    g.hide()
    ready()
    expect(f.children.size).toBe(0)
  })

  it('an older server has the phone page only: that stays beside the sidebar, and the desktop page is asked for again later', () => {
    const { f, g, later } = desk()
    g.show(260)
    f.handlers['did-navigate']({}, 'https://203.0.113.7/desktop.html', 404)
    expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/mobile.html?view=1')
    expect(f.view.setBounds).toHaveBeenLastCalledWith({ x: 260, y: 0, width: 940, height: 800 })
    g.hide()
    g.show(260)
    expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(2)
    g.hide()
    later(61_000)
    g.show(260)
    expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/desktop.html')
    expect(f.children.size).toBe(0)
  })

  it('a VPS that does not answer: tried again while it is wanted, not after', () => {
    vi.useFakeTimers()
    try {
      const { f, g } = desk()
      g.show(260)
      f.handlers['did-fail-load']({}, -102, 'refused', 'https://203.0.113.7/desktop.html', true)
      vi.advanceTimersByTime(5_000)
      expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(2)
      f.handlers['did-fail-load']({}, -102, 'refused', 'https://203.0.113.7/desktop.html', true)
      g.hide()
      vi.advanceTimersByTime(60_000)
      expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(2)
      g.show(260)
      expect(f.view.webContents.loadURL).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a tailnet home never pairs by itself, whatever the page asks', () => {
    const f = fakes()
    const pairUrl = vi.fn(async () => 'https://anna-home.tail1.ts.net/pair#code=ABCD-EFGH')
    guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal, pairUrl }, HOME)!.show()
    expect(f.view.webContents.loadURL).toHaveBeenCalledWith('https://anna-home.tail1.ts.net/mobile.html')
    f.handlers['will-navigate']({ preventDefault: vi.fn() }, NEEDS_PAIRING_URL)
    expect(pairUrl).not.toHaveBeenCalled()
  })

  it('a pinned VPS: only its key for its host; other hosts get the normal check', () => {
    const c = makeSelfSigned('203.0.113.7')
    const proc = pinVerifyProc('203.0.113.7', c.pin)
    const ask = (hostname: string, data: string) => {
      let r = 99
      proc({ hostname, certificate: { data } }, (code) => (r = code))
      return r
    }
    expect(ask('203.0.113.7', c.certPem)).toBe(0)
    expect(ask('203.0.113.7', makeSelfSigned('203.0.113.7').certPem)).toBe(-2)
    expect(ask('203.0.113.7', 'garbage')).toBe(-2)
    expect(ask('example.com', c.certPem)).toBe(-3)
  })

  it('refuses a home without an https origin', () => {
    expect(guestPage({ ...HOME, url: 'http://x' })).toBeNull()
    expect(guestPage({ ...HOME, url: 'not a url' })).toBeNull()
    const f = fakes()
    expect(guestView({ win: f.win, createView: f.createView, openExternal: f.openExternal }, { ...HOME, url: 'file:///etc' })).toBeNull()
  })
})
