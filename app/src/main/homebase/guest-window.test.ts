// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Peer } from '../../shared/homebase'
import { makeSelfSigned } from '../../core/vps/selfsigned'
import { GUEST_STRIP_HEIGHT, guestPage, guestView, NEEDS_PAIRING_URL, pinVerifyProc, type GuestViewLike } from './guest-window'

const HOME: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'anna-home.tail1.ts.net', url: 'https://anna-home.tail1.ts.net' }

function fakes() {
  const handlers: Record<string, (e: { preventDefault(): void }, url: string) => void> = {}
  let openHandler: ((d: { url: string }) => { action: string }) | null = null
  const view: GuestViewLike = {
    webContents: {
      loadURL: vi.fn(async () => undefined),
      on: vi.fn((ev: string, cb: (e: { preventDefault(): void }, url: string) => void) => void (handlers[ev] = cb)),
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
    expect(f.createView).toHaveBeenCalledWith({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, partition: 'persist:homebase-guest' })
    expect(f.view.webContents.loadURL).toHaveBeenCalledWith('https://anna-home.tail1.ts.net/mobile.html')
    expect(f.view.setBounds).toHaveBeenCalledWith({ x: 0, y: GUEST_STRIP_HEIGHT, width: 1200, height: 800 - GUEST_STRIP_HEIGHT })
    expect(f.children.has(f.view)).toBe(true)
    g.hide()
    expect(f.children.has(f.view)).toBe(false)
    expect(g.visible()).toBe(false)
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
    expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/mobile.html?view=1')
    expect(pairUrl).not.toHaveBeenCalled()
    const e = { preventDefault: vi.fn() }
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(e.preventDefault).toHaveBeenCalled()
    await vi.waitFor(() => expect(f.view.webContents.loadURL).toHaveBeenLastCalledWith('https://203.0.113.7/pair#code=ABCD-EFGH&kind=view&name=Anna%20Mac%20(view)'))
    // A page that keeps asking does not make a code each time.
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(pairUrl).toHaveBeenCalledTimes(1)
    now += 20_000
    f.handlers['will-navigate'](e, NEEDS_PAIRING_URL)
    expect(pairUrl).toHaveBeenCalledTimes(2)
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
