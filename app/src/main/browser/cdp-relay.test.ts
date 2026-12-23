import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { startCdpRelay, type CdpRelay, type RelayBackend, type RelayTargetInfo } from './cdp-relay'
import { heldRefusal, SecretBook } from './relay-routes'

const SA = 'a'.repeat(64)
const SB = 'b'.repeat(64)

/** Two profiles; `alfa` has two tabs, `beta` one. The app's own webContents never appear here (only the manager fills it). */
function fakeBackend() {
  const tabs: Record<string, RelayTargetInfo[]> = {
    alfa: [
      { targetId: 'A1', type: 'page', title: 'One', url: 'https://one.test/' },
      { targetId: 'A2', type: 'page', title: 'Two', url: 'https://two.test/' }
    ],
    beta: [{ targetId: 'B1', type: 'page', title: 'Beta', url: 'https://beta.test/' }]
  }
  const sent: { profile: string; targetId: string; method: string; params: unknown }[] = []
  let next = 3
  const backend: RelayBackend = {
    targets: (p) => tabs[p] ?? [],
    send: async (profile, targetId, method, params) => {
      sent.push({ profile, targetId, method, params })
      if (method === 'Fail.me') throw new Error('boom')
      return { echo: method }
    },
    createTarget: async (p, url) => {
      const t: RelayTargetInfo = { targetId: `A${next++}`, type: 'page', title: '', url }
      ;(tabs[p] ??= []).push(t)
      return t.targetId
    },
    closeTarget: async (p, id) => {
      tabs[p] = (tabs[p] ?? []).filter((t) => t.targetId !== id)
    },
    activateTarget: () => undefined,
    still: async (p) => (p === 'alfa' ? { targetId: 'A1', png: 'PNGSTILL', jpeg: 'JPGSTILL' } : null),
    version: () => ({ product: 'Chrome/142.0.0.0', userAgent: 'Mozilla/5.0 Chrome/142.0.0.0' })
  }
  return { backend, tabs, sent }
}

let relay: CdpRelay | null = null
const held = new Set<string>()
const disabled = new Set<string>()
const open: WebSocket[] = []
const commands: string[] = []
afterEach(async () => {
  for (const w of open.splice(0)) w.terminate()
  await relay?.stop()
  relay = null
  held.clear()
  commands.length = 0
  disabled.clear()
})

async function start() {
  const f = fakeBackend()
  relay = await startCdpRelay({
    port: 0,
    port0: true,
    backend: f.backend,
    secrets: new SecretBook(() => ({ alfa: SA, beta: SB })),
    browserIdOf: (p) => ({ alfa: 'bidA', beta: 'bidB' })[p],
    isHeld: (p) => held.has(p),
    enabledOf: (p) => !disabled.has(p),
    onCommand: (p) => void commands.push(p),
    log: () => undefined
  })
  return { ...f, port: relay.port }
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

interface Cdp {
  ws: WebSocket
  call(method: string, params?: object, sessionId?: string): Promise<any>
  events: any[]
}

function connect(port: number, path: string, headers: Record<string, string> = {}): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
    open.push(ws)
    const waiting = new Map<number, (m: any) => void>()
    const events: any[] = []
    let id = 0
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.id !== undefined) waiting.get(m.id)?.(m)
      else events.push(m)
    })
    ws.on('open', () =>
      resolve({
        ws,
        events,
        call: (method, params = {}, sessionId) =>
          new Promise((r) => {
            const n = ++id
            waiting.set(n, r)
            ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }))
          })
      })
    )
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
    ws.on('error', reject)
  })
}

const until = async (fn: () => boolean) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 5))
}

describe('auth: path, secret, Host, Origin', () => {
  it('/json/version answers with the stable browser url; wrong secret, Host or any Origin get the same 404', async () => {
    const { port } = await start()
    const v = await get(port, `/cdp/${SA}/json/version`)
    expect(v.status).toBe(200)
    expect(JSON.parse(v.body).webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${port}/cdp/${SA}/devtools/browser/bidA`)
    expect((await get(port, `/cdp/${'c'.repeat(64)}/json/version`)).status).toBe(404)
    expect((await get(port, `/cdp/${SA}/json/version`, { host: `evil.test:${port}` })).status).toBe(404)
    expect((await get(port, `/cdp/${SA}/json/version`, { host: `127.0.0.1:${port + 1}` })).status).toBe(404)
    expect((await get(port, `/cdp/${SA}/json/version`, { origin: 'http://127.0.0.1' })).status).toBe(404)
    expect((await get(port, `/cdp/${SA}/json/version`, { origin: 'null' })).status).toBe(404)
    expect((await get(port, `/cdp/${SA}%2Fjson/version`)).status).toBe(404)
    expect((await get(port, `/cdp/${SA}/../${SA}/json/version`)).status).toBe(404)
    expect((await get(port, `/json/version`)).status).toBe(404)
  })

  it('/json lists only the profile’s own tabs', async () => {
    const { port } = await start()
    const list = JSON.parse((await get(port, `/cdp/${SB}/json`)).body)
    expect(list.map((t: any) => t.id)).toEqual(['B1'])
    expect(list[0].webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${port}/cdp/${SB}/devtools/page/B1`)
  })

  it('websocket: wrong secret, wrong browser id, Origin or Host never upgrade', async () => {
    const { port } = await start()
    await expect(connect(port, `/cdp/${'c'.repeat(64)}/devtools/browser/bidA`)).rejects.toThrow(/404/)
    await expect(connect(port, `/cdp/${SA}/devtools/browser/bidB`)).rejects.toThrow(/404/)
    await expect(connect(port, `/cdp/${SA}/devtools/browser/bidA`, { origin: 'http://localhost' })).rejects.toThrow(/404/)
    await expect(connect(port, `/cdp/${SA}/devtools/browser/bidA`, { host: `rebind.test:${port}` })).rejects.toThrow(/404/)
    // a page of another profile through this profile's secret
    await expect(connect(port, `/cdp/${SA}/devtools/page/B1`)).rejects.toThrow(/404/)
    const ok = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    expect(ok.ws.readyState).toBe(WebSocket.OPEN)
  })
})

describe('emulated browser level', () => {
  it('targets, attach (flatten), session calls and events, per profile only', async () => {
    const { port, sent } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    const ts = await c.call('Target.getTargets')
    expect(ts.result.targetInfos.map((t: any) => t.targetId)).toEqual(['A1', 'A2'])
    // a target of another profile is invisible
    expect((await c.call('Target.attachToTarget', { targetId: 'B1', flatten: true })).error.message).toMatch(/No target/)
    const att = await c.call('Target.attachToTarget', { targetId: 'A2', flatten: true })
    const sid = att.result.sessionId
    expect(sid).toMatch(/^[0-9A-F]{32}$/)
    expect(c.events.some((e) => e.method === 'Target.attachedToTarget' && e.params.sessionId === sid)).toBe(true)
    const r = await c.call('Page.navigate', { url: 'https://x.test/' }, sid)
    expect(r).toEqual({ id: r.id, result: { echo: 'Page.navigate' }, sessionId: sid })
    expect(sent.at(-1)).toMatchObject({ profile: 'alfa', targetId: 'A2', method: 'Page.navigate' })
    relay!.event('alfa', 'A2', 'Page.loadEventFired', { timestamp: 1 })
    relay!.event('beta', 'A2', 'Page.loadEventFired', { timestamp: 2 }) // another profile: never delivered
    await until(() => c.events.some((e) => e.method === 'Page.loadEventFired'))
    expect(c.events.filter((e) => e.method === 'Page.loadEventFired')).toEqual([{ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: sid }])
    const err = await c.call('Fail.me', {}, sid)
    expect(err.error).toEqual({ code: -32000, message: 'boom' })
    expect((await c.call('Page.navigate', {}, 'NOPE')).error.message).toBe('Session with given id not found.')
  })

  it('unknown and dangerous browser-level methods get -32601', async () => {
    const { port } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    for (const m of ['Browser.close', 'SystemInfo.getInfo', 'Target.createBrowserContext', 'Target.exposeDevToolsProtocol', 'Browser.crash', 'Storage.clearCookies'])
      expect((await c.call(m)).error.code, m).toBe(-32601)
    // Target.* inside a page session never reaches the debugger
    const sid = (await c.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    expect((await c.call('Target.exposeDevToolsProtocol', { targetId: 'A1' }, sid)).error.code).toBe(-32601)
    expect((await c.call('Browser.close', {}, sid)).error.code).toBe(-32601)
    expect((await c.call('Target.setAutoAttach', { autoAttach: true }, sid)).result).toEqual({})
  })

  it('Browser.getVersion, createTarget, closeTarget, discover events', async () => {
    const { port } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    expect((await c.call('Browser.getVersion')).result.product).toBe('Chrome/142.0.0.0')
    await c.call('Target.setDiscoverTargets', { discover: true })
    expect(c.events.filter((e) => e.method === 'Target.targetCreated')).toHaveLength(2)
    const created = await c.call('Target.createTarget', { url: 'about:blank' })
    expect(created.result.targetId).toBe('A3')
    relay!.targetCreated('alfa', { targetId: 'A3', type: 'page', title: '', url: 'about:blank' })
    const sid = (await c.call('Target.attachToTarget', { targetId: 'A3', flatten: true })).result.sessionId
    expect((await c.call('Target.closeTarget', { targetId: 'A3' })).result).toEqual({ success: true })
    expect(new Set(commands)).toEqual(new Set(['alfa']))
    relay!.targetDestroyed('alfa', 'A3')
    await until(() => c.events.some((e) => e.method === 'Target.targetDestroyed'))
    expect(c.events).toContainEqual({ method: 'Target.detachedFromTarget', params: { sessionId: sid, targetId: 'A3' } })
    expect((await c.call('Page.enable', {}, sid)).error.message).toBe('Session with given id not found.')
  })

  it('several clients share a tab: own ids, events to every attached client', async () => {
    const { port } = await start()
    const a = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    const b = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    const sa = (await a.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    const sb = (await b.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    expect(sa).not.toBe(sb)
    const [ra, rb] = await Promise.all([a.call('Page.enable', {}, sa), b.call('Page.enable', {}, sb)])
    // both clients use the same request id: each gets its own answer back
    expect(ra.id).toBe(2)
    expect(rb.id).toBe(2)
    expect(ra.sessionId).toBe(sa)
    expect(rb.sessionId).toBe(sb)
    relay!.event('alfa', 'A1', 'Page.frameNavigated', {})
    await until(() => a.events.some((e) => e.method === 'Page.frameNavigated') && b.events.some((e) => e.method === 'Page.frameNavigated'))
    expect(a.events.find((e) => e.method === 'Page.frameNavigated').sessionId).toBe(sa)
    expect(b.events.find((e) => e.method === 'Page.frameNavigated').sessionId).toBe(sb)
  })

  it('a page-level client talks to its tab without sessions', async () => {
    const { port, sent } = await start()
    const p = await connect(port, `/cdp/${SB}/devtools/page/B1`)
    expect((await p.call('Runtime.evaluate', { expression: '1' })).result).toEqual({ echo: 'Runtime.evaluate' })
    expect(sent.at(-1)).toMatchObject({ profile: 'beta', targetId: 'B1' })
  })
})

describe('while the owner holds the browser', () => {
  it('reads and setup pass, input / navigation / evaluate / tab changes are refused with the Hungarian text', async () => {
    const { port, sent } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    const sid = (await c.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    held.add('alfa')
    for (const m of ['Page.enable', 'Network.enable']) expect((await c.call(m, {}, sid)).result, m).toEqual({ echo: m })
    const before = sent.length
    for (const m of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.navigate', 'Page.reload', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'DOM.setFileInputFiles', 'Emulation.setDeviceMetricsOverride',
      'Accessibility.getFullAXTree', 'DOM.getDocument', 'Network.getCookies', 'Fetch.enable'])
      expect((await c.call(m, {}, sid)).error, m).toEqual({ code: -32000, message: heldRefusal() })
    for (const m of ['Target.createTarget', 'Target.closeTarget', 'Target.activateTarget'])
      expect((await c.call(m, { targetId: 'A2', url: 'about:blank' })).error, m).toEqual({ code: -32000, message: heldRefusal() })
    expect(sent.length).toBe(before) // nothing reached a debugger
    // still attachable and listable
    expect((await c.call('Target.getTargets')).result.targetInfos).toHaveLength(2)
    expect((await c.call('Target.attachToTarget', { targetId: 'A2', flatten: true })).result.sessionId).toBeTruthy()
    // the other profile is not held
    const b = await connect(port, `/cdp/${SB}/devtools/page/B1`)
    expect((await b.call('Input.dispatchMouseEvent', { type: 'mousePressed' })).result).toBeTruthy()
    held.delete('alfa')
    expect((await c.call('Input.dispatchMouseEvent', { type: 'mousePressed' }, sid)).result).toEqual({ echo: 'Input.dispatchMouseEvent' })
  })

  it('the hold is checked when the command is handed over, not when the socket was opened', async () => {
    const { port, sent } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/page/A1`)
    expect((await c.call('Page.navigate', { url: 'https://a.test' })).result).toBeTruthy()
    held.add('alfa')
    const before = sent.length
    expect((await c.call('Page.navigate', { url: 'https://b.test' })).error.message).toBe(heldRefusal())
    expect(sent.length).toBe(before)
  })
})

describe('during a hold the bot sees nothing of the owner’s activity', () => {
  it('events are withheld (a login POST never reaches the bot); a dead tab still does', async () => {
    const { port } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    const sid = (await c.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    await c.call('Network.enable', {}, sid)
    held.add('alfa')
    relay!.syncHold('alfa')
    relay!.event('alfa', 'A1', 'Network.requestWillBeSent', { request: { postData: 'password=secret' } })
    relay!.event('alfa', 'A1', 'Page.screencastFrame', { data: 'x' })
    relay!.event('alfa', 'A1', 'Runtime.consoleAPICalled', {})
    relay!.event('alfa', 'A1', 'Inspector.targetCrashed', {})
    await until(() => c.events.some((e) => e.method === 'Inspector.targetCrashed'))
    expect(c.events.map((e) => e.method)).not.toContain('Network.requestWillBeSent')
    expect(JSON.stringify(c.events)).not.toContain('secret')
    expect(c.events.map((e) => e.method)).not.toContain('Page.screencastFrame')
    held.delete('alfa')
    relay!.syncHold('alfa')
    relay!.event('alfa', 'A1', 'Network.requestWillBeSent', { request: {} })
    await until(() => c.events.some((e) => e.method === 'Network.requestWillBeSent'))
    expect(c.events.filter((e) => e.method === 'Network.requestWillBeSent')).toHaveLength(1)
  })

  it('a request the bot intercepted is let through unseen, so the owner’s page does not hang', async () => {
    const { port, sent } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/page/A1`)
    held.add('alfa')
    relay!.event('alfa', 'A1', 'Fetch.requestPaused', { requestId: 'r1', request: { postData: 'pw' } })
    await until(() => sent.some((x) => x.method === 'Fetch.continueRequest'))
    expect(sent.at(-1)).toMatchObject({ targetId: 'A1', method: 'Fetch.continueRequest', params: { requestId: 'r1' } })
    expect(c.events).toEqual([])
  })

  it('reads come from the snapshot taken when the hold began: the still picture and the old target list', async () => {
    const { port, sent, tabs } = await start()
    const c = await connect(port, `/cdp/${SA}/devtools/browser/bidA`)
    await c.call('Target.setDiscoverTargets', { discover: true })
    const s1 = (await c.call('Target.attachToTarget', { targetId: 'A1', flatten: true })).result.sessionId
    const s2 = (await c.call('Target.attachToTarget', { targetId: 'A2', flatten: true })).result.sessionId
    held.add('alfa')
    relay!.syncHold('alfa')
    await new Promise((r) => setTimeout(r, 5))
    const before = sent.length
    expect((await c.call('Page.captureScreenshot', { format: 'png' }, s1)).result).toEqual({ data: 'PNGSTILL' })
    expect((await c.call('Page.captureScreenshot', { format: 'jpeg' }, s1)).result).toEqual({ data: 'JPGSTILL' })
    // no still of a tab that was not shown
    expect((await c.call('Page.captureScreenshot', {}, s2)).error.message).toBe(heldRefusal())
    expect(sent.length).toBe(before)
    // Anna signs in: the page changes and a sign-in tab opens; the bot sees neither
    tabs.alfa[0] = { ...tabs.alfa[0], title: 'My account', url: 'https://one.test/account?token=secret' }
    tabs.alfa.push({ targetId: 'LOGINTAB', type: 'page', title: 'Login', url: 'https://login.test/' })
    relay!.targetChanged('alfa', tabs.alfa[0])
    relay!.targetCreated('alfa', tabs.alfa[2])
    const got = (await c.call('Target.getTargets')).result.targetInfos
    expect(got.map((t: any) => t.url)).toEqual(['https://one.test/', 'https://two.test/'])
    expect(JSON.stringify(c.events)).not.toContain('secret')
    expect(JSON.stringify(c.events)).not.toContain('LOGINTAB')
    // handed back: the bot learns what changed
    held.delete('alfa')
    relay!.syncHold('alfa')
    await until(() => c.events.some((e) => e.method === 'Target.targetCreated' && e.params.targetInfo.targetId === 'LOGINTAB'))
    expect(c.events.some((e) => e.method === 'Target.targetInfoChanged' && e.params.targetInfo.title === 'My account')).toBe(true)
    expect((await c.call('Page.captureScreenshot', {}, s1)).result).toEqual({ echo: 'Page.captureScreenshot' })
  })
})

describe('the toggle', () => {
  it('a profile whose "Use the browser" is off is not served at all', async () => {
    const { port } = await start()
    disabled.add('alfa')
    expect((await get(port, `/cdp/${SA}/json/version`)).status).toBe(404)
    await expect(connect(port, `/cdp/${SA}/devtools/browser/bidA`)).rejects.toThrow(/404/)
    expect((await get(port, `/cdp/${SB}/json/version`)).status).toBe(200)
  })
})
