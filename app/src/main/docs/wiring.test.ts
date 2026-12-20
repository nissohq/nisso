// @vitest-environment node
import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/nisso-test', on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] }, dialog: {}, shell: {}, safeStorage: {}, powerMonitor: {} }))

import { printablePage } from './wiring'

it('a printed document loads nothing from outside: only embedded images and its own styles', () => {
  const page = printablePage('<!doctype html><html><head><title>x</title></head><body><img src="https://evil.example/p.png"></body></html>')
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)
  expect(csp?.[1]).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'")
  // Before anything of the document, so nothing can load ahead of the policy.
  expect(page.indexOf('<meta http-equiv')).toBe('<!doctype html>'.length)
  expect(page.indexOf('evil.example')).toBeGreaterThan(page.indexOf('Content-Security-Policy'))
})

/** A stand-in for the window's webContents: what the code hooks is kept, so the test can fire it. */
function fakeContents(printToPDF: () => Promise<Buffer>) {
  const hooks: { navigate: ((e: { preventDefault(): void }, url: string) => void)[]; open: (() => { action: string }) | null; request: ((d: { url: string }, cb: (r: { cancel?: boolean }) => void) => void) | null } = {
    navigate: [],
    open: null,
    request: null
  }
  return {
    hooks,
    webContents: {
      printToPDF: vi.fn(printToPDF),
      on: (ev: string, f: (e: { preventDefault(): void }, url: string) => void) => {
        if (ev === 'will-navigate' || ev === 'will-redirect' || ev === 'will-frame-navigate') hooks.navigate.push(f)
      },
      setWindowOpenHandler: (f: () => { action: string }) => void (hooks.open = f),
      session: { webRequest: { onBeforeRequest: (f: typeof hooks.request) => void (hooks.request = f) } }
    }
  }
}

it('the PDF window cannot navigate, open windows, or fetch anything but the page it was given', async () => {
  const pdf = new Uint8Array([37, 80, 68, 70])
  let url = ''
  let opts: { webPreferences?: { partition?: string } } = {}
  const fake = fakeContents(async () => Buffer.from(pdf))
  class FakeWindow {
    webContents = fake.webContents
    constructor(o: typeof opts) {
      opts = o
    }
    async loadURL(u: string) {
      url = u
      // While it is loading, a <meta refresh> or a link tries to leave, and the page asks for remote things.
      const e = { preventDefault: vi.fn() }
      for (const f of fake.hooks.navigate) f(e, 'https://evil.example/next')
      expect(e.preventDefault).toHaveBeenCalled()
      const asked = (u2: string) => new Promise<{ cancel?: boolean }>((res) => fake.hooks.request!({ url: u2 }, res))
      expect(await asked('https://evil.example/p.png')).toEqual({ cancel: true })
      expect(await asked('http://127.0.0.1:1/x')).toEqual({ cancel: true })
      expect(await asked('file:///etc/passwd')).toEqual({ cancel: true })
      expect(await asked(u)).toEqual({ cancel: false })
      expect(fake.hooks.open!()).toEqual({ action: 'deny' })
    }
    destroy() {}
  }
  const { renderPdf } = await import('./wiring')
  const out = await renderPdf('<meta http-equiv="refresh" content="0;url=https://evil.example/"><p>hi</p>', FakeWindow as never)
  expect([...out]).toEqual([...pdf])
  expect(url.startsWith('data:text/html')).toBe(true)
  expect(fake.hooks.navigate.length).toBeGreaterThan(0)
  // Its own session, so blocking requests there leaves the app's windows alone.
  expect(opts.webPreferences?.partition).toBeTruthy()
  expect(opts.webPreferences?.partition?.startsWith('persist:')).toBe(false)
  // data: URLs (the page and its pictures) leak nothing and pass; anything else stays refused.
  expect(await new Promise((res) => fake.hooks.request!({ url: 'data:image/png;base64,AAAA' }, res))).toEqual({ cancel: false })
  expect(await new Promise((res) => fake.hooks.request!({ url: 'https://example.com/x.png' }, res))).toEqual({ cancel: true })
})

it('docPdf runs no script and loads nothing from the network', async () => {
  const made: { opts: unknown; url: string | null; destroyed: boolean }[] = []
  const pdf = new Uint8Array([37, 80, 68, 70])
  class FakeWindow {
    rec: (typeof made)[number]
    webContents = fakeContents(async () => Buffer.from(pdf)).webContents
    constructor(opts: unknown) {
      this.rec = { opts, url: null, destroyed: false }
      made.push(this.rec)
    }
    async loadURL(url: string) {
      this.rec.url = url
    }
    destroy() {
      this.rec.destroyed = true
    }
  }
  const { renderPdf } = await import('./wiring')
  const out = await renderPdf('<p>hi</p><img src="https://evil.example/p.png"><script>alert(1)</script>', FakeWindow as never)
  expect([...out]).toEqual([...pdf])
  expect(made).toHaveLength(1)
  expect(made[0].opts).toMatchObject({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true } })
  const html = decodeURIComponent(made[0].url!.replace(/^data:text\/html;charset=utf-8,/, ''))
  expect(html.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`)).toBe(true)
  expect(made[0].destroyed).toBe(true)
})

it('docPdf refuses a PDF over 20 MB, and the window is gone either way', async () => {
  const destroyed: boolean[] = []
  class Big {
    webContents = fakeContents(async () => Buffer.alloc(20 * 1024 * 1024 + 1)).webContents
    async loadURL() {}
    destroy() {
      destroyed.push(true)
    }
  }
  const { renderPdf } = await import('./wiring')
  await expect(renderPdf('<p>x</p>', Big as never)).rejects.toThrow(/docs\.pdfTooLarge/)
  expect(destroyed).toEqual([true])
})
