import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { addressToUrl, allowedUrl, blockedMethod, BrowserManager, cleanUserAgent, filesAllowed, partitionOf, type ManagerDeps } from './manager'

/** Minimal stand-ins for WebContentsView / WebContents / Session: enough for the manager's bookkeeping. */
function fakeContents() {
  const c = new EventEmitter() as any
  const dbg = new EventEmitter() as any
  dbg.attached = false
  dbg.attach = vi.fn(() => (dbg.attached = true))
  dbg.isAttached = () => dbg.attached
  dbg.detach = vi.fn(() => (dbg.attached = false))
  dbg.sendCommand = vi.fn(async (method: string, params: any) => {
    // Electron reports a dispatched input as an input-event before the command answers.
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') c.emit('input-event', {}, { type: 'mouseDown', x: params.x, y: params.y })
    return { ok: method }
  })
  c.debugger = dbg
  c.url = 'about:blank'
  c.getURL = () => c.url
  c.getTitle = () => 'Address'
  c.isLoading = () => false
  c.isDestroyed = () => false
  c.close = vi.fn()
  c.loadURL = vi.fn(async (u: string) => void (c.url = u))
  c.setWindowOpenHandler = vi.fn()
  c.invalidate = vi.fn()
  c.capturePage = vi.fn(async () => ({ toJPEG: () => Buffer.from('') }))
  return c
}

function setup() {
  const views: any[] = []
  const win = { isDestroyed: () => false, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }, getContentSize: () => [1280, 800] }
  const ses = { clearStorageData: vi.fn(async () => undefined), clearCache: vi.fn(async () => undefined), getUserAgent: () => 'Mozilla/5.0 Chrome/142.0 Electron/45.4.1 nisso/0.1.0 Safari/537.36', setUserAgent: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), on: vi.fn() }
  const person: string[] = []
  const targets: [string, string][] = []
  const deps: ManagerDeps = {
    createView: () => {
      const v = { webContents: fakeContents(), setBounds: vi.fn(), setVisible: vi.fn() }
      views.push(v)
      return v as any
    },
    createPopup: () => {
      throw new Error('no popups here')
    },
    createParking: () => win as any,
    owner: () => win as any,
    fromPartition: vi.fn(() => ses as any),
    downloadsDir: () => '/tmp/x',
    onPersonInput: (p) => void person.push(p),
    onChange: () => undefined,
    onEvent: () => undefined,
    onTarget: (p, kind) => void targets.push([p, kind])
  }
  return { m: new BrowserManager(deps), views, person, targets, deps, ses, win }
}

describe('BrowserManager', () => {
  it('the target list is exactly the profile’s own views', async () => {
    const { m } = setup()
    const a = await m.createTab('alfa', 'https://a.test/')
    const b = await m.createTab('beta')
    expect(m.targets('alfa').map((t) => t.targetId)).toEqual([a])
    expect(m.targets('beta').map((t) => t.targetId)).toEqual([b])
    expect(m.targets('nobody')).toEqual([])
    expect(a).toMatch(/^[0-9A-F]{32}$/)
  })

  it('own partition per profile, devTools off, sandboxed', async () => {
    const { m, deps } = setup()
    const spy = vi.spyOn(deps, 'createView')
    await m.createTab('mira')
    const prefs = spy.mock.calls[0][0].webPreferences
    expect(prefs).toMatchObject({ partition: 'persist:hermes-bot-mira', sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false })
    expect(deps.fromPartition).toHaveBeenCalledWith(partitionOf('mira'))
  })

  it('at most 8 tabs per profile', async () => {
    const { m } = setup()
    for (let i = 0; i < 8; i++) await m.createTab('p')
    await expect(m.createTab('p')).rejects.toThrow('browser.tooManyTabs')
  })

  it('never a file: or other non-web page', async () => {
    const { m } = setup()
    await expect(m.createTab('p', 'file:///etc/passwd')).rejects.toThrow()
    const id = await m.createTab('p')
    await expect(m.send('p', id, 'Page.navigate', { url: 'file:///Users' })).rejects.toThrow()
    await expect(m.send('p', id, 'Page.navigate', { url: 'chrome://settings' })).rejects.toThrow()
    expect(await m.send('p', id, 'Page.navigate', { url: 'https://ok.test' })).toEqual({ ok: 'Page.navigate' })
  })

  it('the bot’s click is not Anna’s input; a press of Anna’s is', async () => {
    const { m, views, person } = setup()
    const id = await m.createTab('p')
    await m.send('p', id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 6 })
    expect(person).toEqual([])
    expect(m.cursor('p')).toEqual({ x: 5, y: 6 })
    views[0].webContents.emit('input-event', {}, { type: 'mouseDown', x: 200, y: 300 })
    expect(person).toEqual(['p'])
    views[0].webContents.emit('input-event', {}, { type: 'mouseMove', x: 1, y: 1 })
    expect(person).toEqual(['p'])
  })

  it('a send to another profile’s tab is refused', async () => {
    const { m } = setup()
    const id = await m.createTab('alfa')
    await expect(m.send('beta', id, 'Page.enable', {})).rejects.toThrow('Target closed')
  })

  it('panel: only the active tab of the shown profile is visible', async () => {
    const { m, views } = setup()
    await m.createTab('alfa')
    await m.createTab('beta')
    m.attach('alfa', { x: 696, y: 210, width: 584, height: 590 })
    expect(views[0].setVisible).toHaveBeenLastCalledWith(true)
    expect(views[0].setBounds).toHaveBeenLastCalledWith({ x: 696, y: 210, width: 584, height: 590 })
    expect(views[1].setVisible).toHaveBeenLastCalledWith(false)
    m.attach('alfa', null)
    expect(views[0].setVisible).toHaveBeenLastCalledWith(false)
  })

  it('a background tab is shown when it is the only one, not over an open tab', async () => {
    const { m } = setup()
    const a = await m.createTab('p', 'about:blank', { background: true })
    expect(m.tabs('p').find((t) => t.active)?.id).toBe(a)
    await m.createTab('p', 'about:blank', { background: true })
    expect(m.tabs('p').find((t) => t.active)?.id).toBe(a)
  })

  it('helpers', () => {
    expect(allowedUrl('https://x')).toBe(true)
    expect(allowedUrl('about:blank')).toBe(true)
    expect(allowedUrl('javascript:alert(1)')).toBe(false)
    expect(allowedUrl('data:text/html,x')).toBe(false)
    expect(addressToUrl('ads.google.com/aw')).toBe('https://ads.google.com/aw')
    expect(addressToUrl('localhost:3000')).toBe('http://localhost:3000')
    expect(addressToUrl('google ads campaign')).toBe('https://www.google.com/search?q=google%20ads%20campaign')
    expect(cleanUserAgent('Mozilla/5.0 Chrome/142.0 Electron/45.4.1 nisso/0.1.0 Safari/537.36')).toBe('Mozilla/5.0 Chrome/142.0 Safari/537.36')
  })
})

describe('downloads and uploads stay in the bot’s own folder', () => {
  it('the download switches and browser-wide domains never reach the debugger', async () => {
    const { m, views } = setup()
    const id = await m.createTab('alfa', 'https://a.test/')
    for (const meth of ['Page.setDownloadBehavior', 'Browser.setDownloadBehavior', 'Browser.close', 'Target.createTarget', 'Tethering.bind', 'SystemInfo.getInfo']) {
      expect(blockedMethod(meth), meth).toBe(true)
      await expect(m.send('alfa', id, meth, { behavior: 'allow', downloadPath: '/Users/x/Library/LaunchAgents' }), meth).rejects.toThrow(/not available/)
    }
    expect(views[0].webContents.debugger.sendCommand).not.toHaveBeenCalledWith('Page.setDownloadBehavior', expect.anything())
    expect(blockedMethod('Page.navigate')).toBe(false)
  })

  it('an upload form only gets files from the downloads folder', async () => {
    const { m, views } = setup()
    const id = await m.createTab('alfa', 'https://a.test/')
    await expect(m.send('alfa', id, 'DOM.setFileInputFiles', { files: ['/Users/x/.ssh/id_ed25519'], nodeId: 1 })).rejects.toThrow(/downloads folder/)
    await expect(m.send('alfa', id, 'DOM.setFileInputFiles', { files: ['/tmp/x/../../etc/passwd'], nodeId: 1 })).rejects.toThrow(/downloads folder/)
    expect(await m.send('alfa', id, 'DOM.setFileInputFiles', { files: ['/tmp/x/123-billing.pdf'], nodeId: 1 })).toEqual({ ok: 'DOM.setFileInputFiles' })
    expect(views[0].webContents.debugger.sendCommand).toHaveBeenCalledTimes(1)
    expect(filesAllowed(['relative.pdf'], '/tmp/x')).toBe(false)
  })
})

describe('forget (bot deleted)', () => {
  it('closes every tab and wipes the partition', async () => {
    const { m, ses } = setup()
    await m.createTab('alfa', 'https://a.test/')
    await m.createTab('alfa', 'https://b.test/')
    await m.forget('alfa')
    expect(m.tabs('alfa')).toEqual([])
    expect(m.targets('alfa')).toEqual([])
    expect(ses.clearStorageData).toHaveBeenCalled()
    expect(ses.clearCache).toHaveBeenCalled()
  })
})
