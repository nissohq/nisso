// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errorMessage } from '../../shared/i18n/errors'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import type { Broadcaster, Sink } from '../broadcast'
import type { Handlers } from '../ipc'
import type { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { decodeArgs } from '../../shared/remote'
import { DeviceStore } from './devices'
import { startBridge, type BridgeOpts } from './server'

const OWNER = 'owner@example.com'

function fakeBroadcaster(): Broadcaster & { sinks: Set<Sink> } {
  const sinks = new Set<Sink>()
  return {
    sinks,
    send(channel, ...args) {
      for (const s of sinks) s(channel, args)
    },
    addSink(s) {
      sinks.add(s)
      return () => void sinks.delete(s)
    }
  }
}

function memFile(): StateFile {
  let v: unknown = null
  return { read: (f: unknown) => v ?? f, write: (x: unknown) => void (v = x) } as unknown as StateFile
}

let tmp: string
let staticDir: string
let bridge: Awaited<ReturnType<typeof startBridge>> | null = null
let devices: DeviceStore
let broadcaster: ReturnType<typeof fakeBroadcaster>
let chat: {
  open: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  clientGone: ReturnType<typeof vi.fn>
  pendingMethod: ReturnType<typeof vi.fn>
}
let handlers: Handlers
let base: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'))
  staticDir = path.join(tmp, 'www')
  fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(staticDir, 'mobile.html'), '<!doctype html><title>m</title>')
  fs.writeFileSync(path.join(staticDir, 'sw.js'), 'self.x=1')
  fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log(1)')
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SECRET')
  devices = new DeviceStore(memFile())
  broadcaster = fakeBroadcaster()
  chat = {
    open: vi.fn(async () => ({ storedId: 's1' })),
    close: vi.fn(),
    create: vi.fn(async () => ({ storedId: 'new' })),
    clientGone: vi.fn(),
    pendingMethod: vi.fn((id: string) => ({ 'srq-pw': 'sudo', 'srq-key': 'secret', 'srq-login': 'vault.save_login', 'srq-ok': 'approval' })[id])
  }
  handlers = {
    [IPC.inbox]: vi.fn(async () => [{ id: 1 }]),
    [IPC.vaultRemove]: vi.fn(),
    [IPC.chatRespond]: vi.fn(),
    [IPC.chatOpen]: vi.fn(),
    [IPC.chatCreate]: vi.fn(),
    [IPC.chatClose]: vi.fn(),
    [IPC.chatUpload]: vi.fn(async (bytes: Uint8Array) => bytes),
    [IPC.adminUpdatePlatform]: vi.fn(async () => undefined),
    [IPC.setAppPrefs]: vi.fn(async (patch: object) => patch),
    [IPC.boards]: vi.fn(async () => {
      throw new Error('An error occurred')
    })
  }
})

afterEach(async () => {
  await bridge?.close()
  bridge = null
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function start(over: Partial<BridgeOpts> = {}): Promise<void> {
  bridge = await startBridge({
    handlers,
    devices,
    broadcaster,
    chat: chat as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: { state: 'live' }, inbox: [{ id: 1 }] }),
    staticDir,
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    helloTimeoutMs: 50,
    ...over
  })
  base = `http://127.0.0.1:${bridge.port}`
}

function pair(): { deviceId: string; token: string } {
  const { code } = devices.startPairing()
  return devices.exchange(code, 'iPhone')!
}

function rpc(key: string, args: unknown[], headers: Record<string, string>) {
  return fetch(`${base}/api/rpc/${key}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ args })
  })
}

const auth = (token: string) => ({ 'Tailscale-User-Login': OWNER, Authorization: `Bearer ${token}` })

function rawGet(p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: bridge!.port, path: p, method: 'GET' }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode!, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

type Msg = { channel: string; args: unknown[] }

function connect(headers: Record<string, string> = { 'Tailscale-User-Login': OWNER }, autoPong = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge!.port}/api/events`, { headers, autoPong })
  const messages: Msg[] = []
  const control: { type: string }[] = []
  ws.on('message', (d) => {
    const m = JSON.parse(String(d))
    if (typeof m.type === 'string') control.push(m)
    else messages.push(m)
  })
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
  const opened = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve())
    ws.on('error', reject)
  })
  return { ws, messages, control, closed, opened }
}

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('bridge http', () => {
  it('403 without the Tailscale header in packaged mode, even with a valid token', async () => {
    await start()
    const { token } = pair()
    const res = await rpc('inbox', [], { Authorization: `Bearer ${token}` })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: '⟦mobile.forbidden⟧{}' })
    const wrong = await rpc('inbox', [], { 'Tailscale-User-Login': 'other@example.com', Authorization: `Bearer ${token}` })
    expect(wrong.status).toBe(403)
    expect(handlers[IPC.inbox]).not.toHaveBeenCalled()
  })

  it('403 when the owner login is unknown', async () => {
    await start({ ownerLogin: () => null })
    const { token } = pair()
    expect((await rpc('inbox', [], auth(token))).status).toBe(403)
  })

  it('devMode skips only the header check; a missing token is still 401', async () => {
    await start({ devMode: true })
    {
      const r = await rpc('inbox', [], {})
      expect(r.status).toBe(401)
      expect(await r.json()).toEqual({ error: '⟦common.noPermission⟧{}' })
    }
    expect((await rpc('inbox', [], { Authorization: 'Bearer nope' })).status).toBe(401)
    const { token } = pair()
    const ok = await rpc('inbox', [], { Authorization: `Bearer ${token}` })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, value: [{ id: 1 }] })
  })

  it('rpc calls the handler with decoded args and encodes the result', async () => {
    await start()
    const { token } = pair()
    const res = await rpc('chatUpload', [{ $bytes: Buffer.from([1, 2, 255]).toString('base64') }, 'a.png'], auth(token))
    const body = (await res.json()) as { ok: boolean; value: unknown }
    expect(body.ok).toBe(true)
    const got = (handlers[IPC.chatUpload] as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(got[0]).toBeInstanceOf(Uint8Array)
    expect([...got[0]]).toEqual([1, 2, 255])
    expect(got[1]).toBe('a.png')
    expect([...(decodeArgs(body.value) as Uint8Array)]).toEqual([1, 2, 255])
  })

  it('projectItems: a published app has no url on the phone', async () => {
    handlers[IPC.projectItems] = vi.fn(async () => ({ sessions: [], docs: [], tasks: [], jobs: [], apps: [{ slug: 'shop', url: 'http://127.0.0.1:1/apps/shop/' }], failed: [] }))
    await start()
    const res = await rpc('projectItems', ['p_1'], auth(pair().token))
    expect(await res.json()).toMatchObject({ ok: true, value: { apps: [{ slug: 'shop', url: null }] } })
  })

  it('denied channel answers 403 Only on the Mac and never calls the handler', async () => {
    await start()
    const { token } = pair()
    const res = await rpc('vaultRemove', ['x'], auth(token))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: '⟦mobile.macOnly⟧{}' })
    expect(handlers[IPC.vaultRemove]).not.toHaveBeenCalled()
  })

  it('the phone may not answer a sudo/secret prompt; other requests pass through', async () => {
    await start()
    const { token } = pair()
    for (const id of ['srq-pw', 'srq-key', 'srq-login']) {
      const res = await rpc('chatRespond', [id, { value: 'x' }], auth(token))
      expect(res.status).toBe(403)
    }
    expect(handlers[IPC.chatRespond]).not.toHaveBeenCalled()
    const ok = await rpc('chatRespond', ['srq-ok', { choice: 'once' }], auth(token))
    expect(ok.status).toBe(200)
    expect(handlers[IPC.chatRespond]).toHaveBeenCalledWith('srq-ok', { choice: 'once' })
  })

  it('unknown keys are refused by policy, prototype keys included', async () => {
    await start()
    const { token } = pair()
    expect((await rpc('nope', [], auth(token))).status).toBe(403)
    expect((await rpc('constructor', [], auth(token))).status).toBe(403)
  })

  it('gates run in order: header, token, policy, handler', async () => {
    await start()
    expect((await rpc('vaultRemove', [], { Authorization: 'Bearer nope' })).status).toBe(403)
    expect((await rpc('vaultRemove', [], { 'Tailscale-User-Login': OWNER })).status).toBe(401)
    expect((await rpc('bots', [], { 'Tailscale-User-Login': OWNER })).status).toBe(401)
  })

  it('caps the pair body', async () => {
    await start()
    const res = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Tailscale-User-Login': OWNER },
      body: JSON.stringify({ code: 'x', name: 'n'.repeat(10_000) })
    })
    expect(res.status).toBe(413)
    // The phone decodes this through errorMessage: it must be a real code, never a bare key.
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('⟦mobile.tooLarge⟧{}')
    expect(errorMessage(body.error)).toBe('The request is too large.')
  })

  it('remote channel without a handler is 404', async () => {
    await start()
    const { token } = pair()
    expect((await rpc('bots', [], auth(token))).status).toBe(404)
  })

  it('handler error becomes {ok:false,error}', async () => {
    await start()
    const { token } = pair()
    const res = await rpc('boards', [], auth(token))
    expect(await res.json()).toEqual({ ok: false, error: 'An error occurred' })
  })

  it('rejects a malformed body with 400', async () => {
    await start()
    const { token } = pair()
    const res = await fetch(`${base}/api/rpc/inbox`, { method: 'POST', headers: auth(token), body: '{nope' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('⟦mobile.badRequest⟧{}')
  })

  it('chatOpen goes to chat.open with device client id', async () => {
    await start()
    const { token, deviceId } = pair()
    const res = await rpc('chatOpen', ['s1', 'nim'], auth(token))
    expect(await res.json()).toEqual({ ok: true, value: { storedId: 's1' } })
    expect(chat.open).toHaveBeenCalledWith('s1', 'nim', `device:${deviceId}`)
    expect(handlers[IPC.chatOpen]).not.toHaveBeenCalled()
    await rpc('chatCreate', ['nim', 'T'], auth(token))
    expect(chat.create).toHaveBeenCalledWith('nim', 'T', undefined, undefined, `device:${deviceId}`)
    await rpc('chatCreate', ['nim', null, null, null, 'p_1'], auth(token))
    expect(chat.create).toHaveBeenLastCalledWith('nim', undefined, undefined, undefined, `device:${deviceId}`, { projectId: 'p_1' })
    await rpc('chatClose', ['s1'], auth(token))
    expect(chat.close).toHaveBeenCalledWith('s1', `device:${deviceId}`)
  })

  it('pair exchanges a code and returns a working token', async () => {
    await start()
    const { code } = devices.startPairing()
    const noHeader = await fetch(`${base}/api/pair`, { method: 'POST', body: JSON.stringify({ code, name: 'iPhone' }) })
    expect(noHeader.status).toBe(403)
    expect(await noHeader.json()).toEqual({ error: '⟦mobile.forbidden⟧{}' })
    const bad = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Tailscale-User-Login': OWNER },
      body: JSON.stringify({ code: 'WRONG', name: 'iPhone' })
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: '⟦mobile.pairInvalid⟧{}' })
    const res = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Tailscale-User-Login': OWNER },
      body: JSON.stringify({ code, name: 'iPhone' })
    })
    expect(res.status).toBe(200)
    const { deviceId, token } = (await res.json()) as { deviceId: string; token: string }
    expect(devices.list().map((d) => d.id)).toEqual([deviceId])
    expect((await rpc('inbox', [], auth(token))).status).toBe(200)
  })

  it('static: /../ traversal is 404; / serves mobile.html with the CSP header', async () => {
    await start()
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/%00']) {
      const r = await rawGet(p)
      expect(r.status).toBe(404)
      expect(r.body).not.toContain('SECRET')
    }
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<title>m</title>')
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'"
    )
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
    const js = await fetch(`${base}/assets/app.js`)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toMatch(/javascript/)
    expect((await fetch(`${base}/missing.js`)).status).toBe(404)
  })
})

describe('bridge ws', () => {
  it('rejects the upgrade without the Tailscale header', async () => {
    await start()
    const c = connect({})
    await expect(c.opened).rejects.toThrow(/403/)
  })

  it('no hello in time closes 4401', async () => {
    await start()
    const c = connect()
    await c.opened
    expect(await c.closed).toBe(4401)
  })

  it('a bad token in hello closes 4401', async () => {
    await start()
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token: 'nope', visible: true }))
    expect(await c.closed).toBe(4401)
  })

  it('hello sends snapshots, then forwards broadcast channels; non-push channels are not forwarded', async () => {
    await start()
    const { token } = pair()
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.messages.length >= 2)
    expect(c.control[0]).toEqual({ type: 'ready' })
    expect(c.messages.slice(0, 2)).toEqual([
      { channel: 'conn', args: [{ state: 'live' }] },
      { channel: 'inboxChanged', args: [[{ id: 1 }]] }
    ])
    expect(bridge!.anyVisible()).toBe(true)
    broadcaster.send(IPC.openItem, 'x')
    broadcaster.send(IPC.chatEvent, { type: 't', bytes: new Uint8Array([7]) })
    await waitFor(() => c.messages.length >= 3)
    expect(c.messages[2]).toEqual({ channel: 'chatEvent', args: [{ type: 't', bytes: { $bytes: 'Bw==' } }] })
    await new Promise((r) => setTimeout(r, 20))
    expect(c.messages).toHaveLength(3)
  })

  it('does not forward before hello', async () => {
    await start()
    const c = connect()
    await c.opened
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await new Promise((r) => setTimeout(r, 20))
    expect(c.messages).toHaveLength(0)
  })

  it('visibility false and close both call chat.clientGone', async () => {
    await start()
    const { token, deviceId } = pair()
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.messages.length >= 2)
    c.ws.send(JSON.stringify({ type: 'visibility', visible: false }))
    await waitFor(() => chat.clientGone.mock.calls.length === 1)
    expect(chat.clientGone).toHaveBeenCalledWith(`device:${deviceId}`)
    expect(bridge!.anyVisible()).toBe(false)
    c.ws.send(JSON.stringify({ type: 'visibility', visible: true }))
    await waitFor(() => bridge!.anyVisible())
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => c.messages.some((m) => m.channel === 'chatEvent'))
    c.ws.close()
    await waitFor(() => chat.clientGone.mock.calls.length === 2)
    expect(chat.clientGone).toHaveBeenLastCalledWith(`device:${deviceId}`)
    expect(bridge!.anyVisible()).toBe(false)
  })

  it("a late close of the phone's old socket keeps the claims of its new socket", async () => {
    await start()
    const { token } = pair()
    const old = connect()
    await old.opened
    old.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => old.control.length >= 1)
    const fresh = connect()
    await fresh.opened
    fresh.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => fresh.control.length >= 1)
    old.ws.close()
    await old.closed
    await new Promise((r) => setTimeout(r, 20))
    expect(chat.clientGone).not.toHaveBeenCalled()
    fresh.ws.close()
    await waitFor(() => chat.clientGone.mock.calls.length === 1)
  })

  it('revoke closes sockets (4401)', async () => {
    await start()
    const { token, deviceId } = pair()
    const other = pair()
    const c = connect()
    const d = connect()
    await Promise.all([c.opened, d.opened])
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    d.ws.send(JSON.stringify({ type: 'hello', token: other.token, visible: true }))
    await waitFor(() => c.messages.length >= 2 && d.messages.length >= 2)
    devices.revoke(deviceId)
    expect(await c.closed).toBe(4401)
    expect(d.ws.readyState).toBe(WebSocket.OPEN)
    // Pushes go on to the other phone only, and the revoked token opens nothing any more.
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => d.messages.length >= 3)
    expect(c.messages).toHaveLength(2)
    expect((await rpc('inbox', [], auth(token))).status).toBe(401)
    d.ws.close()
    await d.closed
  })

  it('heartbeat: a socket that answers pongs stays and gets app-level pings', async () => {
    await start({ heartbeatMs: 20 })
    const { token } = pair()
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.control.filter((m) => m.type === 'ping').length >= 3)
    expect(c.ws.readyState).toBe(WebSocket.OPEN)
    expect(chat.clientGone).not.toHaveBeenCalled()
    expect(bridge!.anyVisible()).toBe(true)
  })

  it('heartbeat: a socket that misses a pong is terminated, clientGone runs, anyVisible drops', async () => {
    await start({ heartbeatMs: 20 })
    const { token, deviceId } = pair()
    const c = connect(undefined, false)
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.messages.length >= 2)
    expect(bridge!.anyVisible()).toBe(true)
    // Silence the client completely (no messages, no pongs), as a phone that dropped off the network.
    await waitFor(() => chat.clientGone.mock.calls.length === 1, 2000)
    expect(chat.clientGone).toHaveBeenCalledWith(`device:${deviceId}`)
    expect(bridge!.anyVisible()).toBe(false)
    expect(await c.closed).toBe(1006)
  })

  it('a throwing snapshot or clientGone never escapes the listener', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    chat.clientGone.mockImplementation(() => {
      throw new Error('boom')
    })
    await start({
      snapshot: () => {
        throw new Error('snap')
      }
    })
    const { token } = pair()
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => err.mock.calls.length >= 1)
    expect(bridge!.anyVisible()).toBe(true)
    expect(c.control).toEqual([{ type: 'ready' }])
    c.ws.close()
    await waitFor(() => chat.clientGone.mock.calls.length === 1)
    await waitFor(() => err.mock.calls.length >= 2)
    expect(bridge!.anyVisible()).toBe(false)
    err.mockRestore()
  })

  it('revoke stops pushes at once and terminates a socket that never completes the close', async () => {
    await start({ revokeGraceMs: 30 })
    const { token, deviceId } = pair()
    const c = connect(undefined, false)
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.messages.length >= 2)
    // A half-open phone: it never reads the close frame.
    ;(c.ws as unknown as { _socket: { pause(): void } })._socket.pause()
    const terminate = vi.spyOn(WebSocket.prototype, 'terminate')
    devices.revoke(deviceId)
    expect(chat.clientGone).toHaveBeenCalledWith(`device:${deviceId}`)
    expect(bridge!.anyVisible()).toBe(false)
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => terminate.mock.calls.length === 1)
    terminate.mockRestore()
    ;(c.ws as unknown as { _socket: { resume(): void } })._socket.resume()
    await c.closed
    expect(c.messages).toHaveLength(2)
  })

  it('close() stops forwarding and frees the port', async () => {
    await start()
    await bridge!.close()
    bridge = null
    expect(broadcaster.sinks.size).toBe(0)
    expect(devices.listenerCount('revoked')).toBe(0)
  })
})

describe('adminUpdatePlatform remote guard', () => {
  it('rejects env and clearEnv from the phone, passes an enabled toggle through', async () => {
    await start()
    const { token } = pair()
    for (const update of [{ env: { K: 'v' } }, { clearEnv: ['K'] }, { enabled: true, env: {} }]) {
      const res = await rpc('adminUpdatePlatform', ['telegram', update, 'default'], auth(token))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: '⟦mobile.macOnly⟧{}' })
    }
    expect(handlers[IPC.adminUpdatePlatform]).not.toHaveBeenCalled()
    const ok = await rpc('adminUpdatePlatform', ['telegram', { enabled: false }, 'default'], auth(token))
    expect(ok.status).toBe(200)
    expect(handlers[IPC.adminUpdatePlatform]).toHaveBeenCalledWith('telegram', { enabled: false }, 'default')
  })
})

describe('setAppPrefs remote guard', () => {
  it('rejects language, ownerName, documentRoots and toolAliasSlug from the phone, passes other prefs through', async () => {
    await start()
    const { token } = pair()
    for (const patch of [
      { documentRoots: [{ label: 'Root', path: '/' }] },
      { language: 'en' },
      { ownerName: 'Somebody' },
      { toolAliasSlug: 'somebody' },
      { notificationsEnabled: false, documentRoots: [] }
    ]) {
      const res = await rpc('setAppPrefs', [patch], auth(token))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: '⟦mobile.macOnly⟧{}' })
    }
    expect(handlers[IPC.setAppPrefs]).not.toHaveBeenCalled()
    const ok = await rpc('setAppPrefs', [{ notificationsEnabled: false }], auth(token))
    expect(ok.status).toBe(200)
    expect(handlers[IPC.setAppPrefs]).toHaveBeenCalledWith({ notificationsEnabled: false })
  })
})

describe('push routes', () => {
  const SUB = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'BPk_1', auth: 'au-2' } }
  let push: { publicKey: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn>; unsubscribe: ReturnType<typeof vi.fn>; test: ReturnType<typeof vi.fn> }
  const startPush = () => {
    push = { publicKey: vi.fn(() => 'PK'), subscribe: vi.fn(), unsubscribe: vi.fn(), test: vi.fn(async () => undefined) }
    return start({ push: push as unknown as BridgeOpts['push'] })
  }
  const call = (method: string, p: string, headers: Record<string, string>, body?: string) =>
    fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body })

  it('push key needs a token', async () => {
    await startPush()
    const { token } = pair()
    expect((await call('GET', '/api/push/key', { 'Tailscale-User-Login': OWNER })).status).toBe(401)
    const res = await call('GET', '/api/push/key', auth(token))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ publicKey: 'PK' })
  })

  it('push routes need the Tailscale header in packaged mode', async () => {
    await startPush()
    const { token } = pair()
    expect((await call('GET', '/api/push/key', { Authorization: `Bearer ${token}` })).status).toBe(403)
  })

  it('subscribe stores a valid subscription for the calling device', async () => {
    await startPush()
    const { deviceId, token } = pair()
    const res = await call('PUT', '/api/push/subscription', auth(token), JSON.stringify(SUB))
    expect(res.status).toBe(200)
    expect(push.subscribe).toHaveBeenCalledWith(deviceId, SUB)
  })

  it('subscribe rejects an invalid one', async () => {
    await startPush()
    const { token } = pair()
    const bad = await call('PUT', '/api/push/subscription', auth(token), JSON.stringify({ ...SUB, endpoint: 'https://evil.example/x' }))
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: '⟦mobile.invalidSubscription⟧{}' })
    expect((await call('PUT', '/api/push/subscription', auth(token), 'not json')).status).toBe(400)
    expect(push.subscribe).not.toHaveBeenCalled()
  })

  it('unsubscribe removes it', async () => {
    await startPush()
    const { deviceId, token } = pair()
    expect((await call('DELETE', '/api/push/subscription', auth(token))).status).toBe(200)
    expect(push.unsubscribe).toHaveBeenCalledWith(deviceId)
  })

  it('test calls push.test and maps a rejection to {ok:false,error}', async () => {
    await startPush()
    const { deviceId, token } = pair()
    const ok = await call('POST', '/api/push/test', auth(token))
    expect(await ok.json()).toEqual({ ok: true })
    expect(push.test).toHaveBeenCalledWith(deviceId)
    push.test.mockRejectedValueOnce(new Error('410'))
    const res = await call('POST', '/api/push/test', auth(token))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, error: '410' })
  })

  it('wrong method is 405', async () => {
    await startPush()
    const { token } = pair()
    expect((await call('POST', '/api/push/key', auth(token))).status).toBe(405)
  })

  it('without a push service the routes are 404', async () => {
    await start()
    const { token } = pair()
    expect((await call('GET', '/api/push/key', auth(token))).status).toBe(404)
  })

  it('sw.js is served with Cache-Control no-cache', async () => {
    await start()
    const res = await fetch(`${base}/sw.js`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-cache')
  })

  it('visibleDeviceIds lists only visible authenticated devices', async () => {
    await start()
    const a = pair()
    const b = pair()
    const ca = connect()
    const cb = connect()
    const cn = connect()
    await Promise.all([ca.opened, cb.opened, cn.opened])
    ca.ws.send(JSON.stringify({ type: 'hello', token: a.token, visible: true }))
    cb.ws.send(JSON.stringify({ type: 'hello', token: b.token, visible: false }))
    await waitFor(() => ca.messages.length >= 2 && cb.messages.length >= 2)
    expect(bridge!.visibleDeviceIds()).toEqual(new Set([a.deviceId]))
    ca.ws.send(JSON.stringify({ type: 'visibility', visible: false }))
    await waitFor(() => bridge!.visibleDeviceIds().size === 0)
    ca.ws.close(); cb.ws.close(); cn.ws.close()
  })
})

describe('homebase', () => {
  it('GET /api/home answers with the state', async () => {
    await start({ homeState: () => ({ home: 'vps-1', generation: 4, url: 'https://vps.ts.net' }) })
    const { token } = pair()
    const ok = await fetch(`${base}/api/home`, { headers: { 'Tailscale-User-Login': OWNER, Authorization: `Bearer ${token}` } })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ home: 'vps-1', generation: 4, url: 'https://vps.ts.net' })
    expect((await fetch(`${base}/api/home`, { headers: { 'Tailscale-User-Login': OWNER } })).status).toBe(401)
    expect((await fetch(`${base}/api/home`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403)
  })

  it('a home never proxies', async () => {
    const proxy = { active: vi.fn(() => false), http: vi.fn(), upgrade: vi.fn() }
    await start({ proxy })
    const { token } = pair()
    const r = await fetch(`${base}/api/rpc/inbox`, { method: 'POST', headers: { 'Tailscale-User-Login': OWNER, Authorization: `Bearer ${token}` }, body: '{"args":[]}' })
    expect(await r.json()).toEqual({ ok: true, value: [{ id: 1 }] })
    expect(proxy.http).not.toHaveBeenCalled()
  })
})


describe('requests that a web page makes', () => {
  const send = (method: string, p: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const body = method === 'GET' ? '' : '{"args":[]}'
      const r = http.request({ host: '127.0.0.1', port: bridge!.port, path: p, method, headers: { 'Tailscale-User-Login': OWNER, 'content-length': body.length, ...headers } }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode!))
      })
      r.on('error', reject)
      r.end(body)
    })

  it('a rebound Host and a cross-site POST are refused before any gate; the phone behind tailscale serve works', async () => {
    await start()
    const auth = { authorization: `Bearer ${pair().token}` }
    const host = 'mac.tail1234.ts.net:8781'
    expect(await send('POST', '/api/rpc/inbox', { ...auth, host, origin: `https://${host}`, 'sec-fetch-site': 'same-origin' })).toBe(200)
    expect(await send('POST', '/api/rpc/inbox', { ...auth, host })).toBe(200)
    expect(await send('GET', '/', { host, 'sec-fetch-site': 'cross-site' })).toBe(200)
    expect(await send('GET', '/', { host: 'evil.example' })).toBe(403)
    expect(await send('POST', '/api/rpc/inbox', { ...auth, host: 'evil.example:9781' })).toBe(403)
    expect(await send('POST', '/api/rpc/inbox', { ...auth, host, origin: 'https://evil.example' })).toBe(403)
    expect(await send('POST', '/api/pair', { host, 'sec-fetch-site': 'cross-site' })).toBe(403)
    expect(handlers[IPC.inbox]).toHaveBeenCalledTimes(2)
  })

  it('a socket opened by another site is refused', async () => {
    await start()
    const status = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bridge!.port}/api/events`, { headers: { 'Tailscale-User-Login': OWNER, ...headers } })
        ws.on('unexpected-response', (_r, res) => resolve(res.statusCode!))
        ws.on('open', () => (ws.terminate(), resolve(101)))
        ws.on('error', () => undefined)
      })
    const host = 'mac.tail1234.ts.net:8781'
    expect(await status({ host, origin: `https://${host}` })).toBe(101)
    expect(await status({})).toBe(101)
    expect(await status({ host, origin: 'https://evil.example' })).toBe(403)
    expect(await status({ host: 'evil.example' })).toBe(403)
  })
})
