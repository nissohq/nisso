// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errorMessage } from '../../shared/i18n/errors'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import WebSocket from 'ws'
import type { Broadcaster, Sink } from '../broadcast'
import type { Handlers } from '../ipc'
import type { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { MAX_PCM } from '../../shared/dictation'
import { decodeArgs, encodeArgs } from '../../shared/remote'
import { DeviceStore } from './devices'
import { setCurrentPrefs, type Prefs } from '../prefs'
import { startBridge, type BridgeOpts } from './server'
import { createBridgeAuth, type BridgeAuth } from './auth'
import { newMacDeviceKey, signedText, signWithMacKey } from '../../core/auth/keys'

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

async function waitFor(cond: () => boolean, ms = 30_000): Promise<void> {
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

  it('the phone may transcribe but not turn it on; a machine without a screen of its own takes the switch too', async () => {
    const setOn = (handlers[IPC.dictationSetOn] = vi.fn(async () => ({ state: 'ready' })))
    handlers[IPC.dictationTranscribe] = vi.fn(async () => 'Hello.')
    // The table is the window's too, where the answer is yes.
    handlers[IPC.dictationMaySwitch] = vi.fn(async () => true)
    await start()
    const { token } = pair()
    expect(await (await rpc('dictationTranscribe', [{ $bytes: 'AAA=' }], auth(token))).json()).toEqual({ ok: true, value: 'Hello.' })
    expect(await (await rpc('dictationMaySwitch', [], auth(token))).json()).toEqual({ ok: true, value: false })
    for (const on of [true, false]) {
      const refused = await rpc('dictationSetOn', [on], auth(token))
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ error: '⟦mobile.macOnly⟧{}' })
    }
    expect(setOn).not.toHaveBeenCalled()
    await bridge!.close()
    await start({ headless: true })
    expect((await rpc('dictationSetOn', [true], {})).status).toBe(403)
    expect(await (await rpc('dictationSetOn', [true], auth(token))).json()).toEqual({ ok: true, value: { state: 'ready' } })
    expect(await (await rpc('dictationMaySwitch', [], auth(token))).json()).toEqual({ ok: true, value: true })
    expect((await rpc('vaultRemove', ['x'], auth(token))).status).toBe(403)
  })

  it('5 minutes of sound fit through the bridge', async () => {
    const got: Uint8Array[] = []
    handlers[IPC.dictationTranscribe] = vi.fn(async (pcm: Uint8Array) => (got.push(pcm), 'Hello.'))
    await start()
    const sound = new Uint8Array(MAX_PCM).fill(200)
    // As the phone's client sends it.
    const res = await rpc('dictationTranscribe', encodeArgs([sound]) as unknown[], auth(pair().token))
    expect(await res.json()).toEqual({ ok: true, value: 'Hello.' })
    expect(Buffer.compare(got[0], sound)).toBe(0)
  })

  it('a phone that stops waiting ends its transcription; one that waits does not', async () => {
    const signals: AbortSignal[] = []
    handlers[IPC.dictationTranscribe] = vi.fn((_pcm: Uint8Array, gone: AbortSignal) => (signals.push(gone), new Promise((_, no) => gone.addEventListener('abort', () => no(gone.reason)))))
    await start()
    const { token } = pair()
    const off = new AbortController()
    const call = fetch(`${base}/api/rpc/dictationTranscribe`, { method: 'POST', headers: auth(token), body: '{"args":[{"$bytes":"AAA="}]}', signal: off.signal })
    call.catch(() => undefined)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    expect(signals[0].aborted).toBe(false)
    off.abort()
    await vi.waitFor(() => expect(signals[0].aborted).toBe(true))
    // The bridge lives on, and other calls are told nothing.
    expect((await rpc('inbox', [], auth(token))).status).toBe(200)
    expect(handlers[IPC.inbox]).toHaveBeenCalledExactlyOnceWith()
  })

  it('projectItems: a published app has no url on the phone', async () => {
    handlers[IPC.projectItems] = vi.fn(async () => ({ sessions: [], docs: [], tasks: [], jobs: [], apps: [{ slug: 'shop', url: 'http://127.0.0.1:1/apps/shop/' }], failed: [] }))
    await start()
    const res = await rpc('projectItems', ['p_1'], auth(pair().token))
    expect(await res.json()).toMatchObject({ ok: true, value: { apps: [{ slug: 'shop', url: null }] } })
  })

  it('appsList: every url is null on the phone, thumbnail kept', async () => {
    handlers[IPC.appsList] = vi.fn(async () => [{ slug: 'shop', url: 'http://127.0.0.1:1/apps/shop/', thumbnail: 'data:x' }])
    await start()
    const res = await rpc('appsList', [], auth(pair().token))
    expect(await res.json()).toEqual({ ok: true, value: [{ slug: 'shop', url: null, thumbnail: 'data:x' }] })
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

  it("one hidden socket keeps the chats of another socket of the same phone that is still visible", async () => {
    await start()
    const { token, deviceId } = pair()
    // The phone page in a WebView under a native screen, and the native chat beside it.
    const page = connect()
    const native = connect()
    await Promise.all([page.opened, native.opened])
    page.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    native.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => page.control.length >= 1 && native.control.length >= 1)
    page.ws.send(JSON.stringify({ type: 'visibility', visible: false }))
    await new Promise((r) => setTimeout(r, 30))
    // The native chat's open conversation stays claimed, so its next send is not refused.
    expect(chat.clientGone).not.toHaveBeenCalled()
    expect(bridge!.visibleDeviceIds()).toEqual(new Set([deviceId]))
    // The whole phone goes to the background: now its chats are released.
    native.ws.send(JSON.stringify({ type: 'visibility', visible: false }))
    await waitFor(() => chat.clientGone.mock.calls.length === 1)
    expect(chat.clientGone).toHaveBeenCalledWith(`device:${deviceId}`)
    expect(bridge!.anyVisible()).toBe(false)
    page.ws.close(); native.ws.close()
  })

  it('a visible socket that closes with only a hidden socket of the phone left releases its chats', async () => {
    await start()
    const { token, deviceId } = pair()
    const page = connect()
    const native = connect()
    await Promise.all([page.opened, native.opened])
    page.ws.send(JSON.stringify({ type: 'hello', token, visible: false }))
    native.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => page.control.length >= 1 && native.control.length >= 1)
    await new Promise((r) => setTimeout(r, 20))
    expect(chat.clientGone).not.toHaveBeenCalled()
    native.ws.close()
    await waitFor(() => chat.clientGone.mock.calls.length === 1)
    expect(chat.clientGone).toHaveBeenCalledWith(`device:${deviceId}`)
    page.ws.close()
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

describe('setAppPrefs remote guard', () => {
  it('rejects language, ownerName, documentRoots and toolAliasSlug from the phone, passes other prefs through', async () => {
    await start()
    const { token } = pair()
    for (const patch of [
      { documentRoots: [{ label: 'Root', path: '/' }] },
      { edgeTab: false },
      { edgeGlass: 50 },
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
  let push: Record<'publicKey' | 'subscribe' | 'unsubscribe' | 'test' | 'when' | 'setWhen', ReturnType<typeof vi.fn>>
  const startPush = () => {
    push = { publicKey: vi.fn(() => 'PK'), subscribe: vi.fn(), unsubscribe: vi.fn(), test: vi.fn(async () => undefined), when: vi.fn(() => ({ when: 'always', choices: ['always', 'never'] })), setWhen: vi.fn() }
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

  it('subscribe takes the registration of the iPhone app', async () => {
    await startPush()
    const { deviceId, token } = pair()
    const expo = { kind: 'expo', token: 'ExponentPushToken[abcdefghij]', key: Buffer.alloc(32, 1).toString('base64url') }
    expect((await call('PUT', '/api/push/subscription', auth(token), JSON.stringify(expo))).status).toBe(200)
    expect(push.subscribe).toHaveBeenCalledWith(deviceId, expo)
    const bad = await call('PUT', '/api/push/subscription', auth(token), JSON.stringify({ ...expo, token: 'https://evil' }))
    expect(bad.status).toBe(400)
    expect(await bad.text()).not.toContain(expo.key)
    expect(push.subscribe).toHaveBeenCalledTimes(1)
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

  it('when: read and set for the calling device, and only what is offered here', async () => {
    await startPush()
    const { deviceId, token } = pair()
    const put = (body: string) => call('PUT', '/api/push/when', auth(token), body)
    const got = await call('GET', '/api/push/when', auth(token))
    expect([got.status, await got.json()]).toEqual([200, { when: 'always', choices: ['always', 'never'] }])
    expect(push.when).toHaveBeenCalledWith(deviceId)
    for (const bad of ['{"when":"away"}', '{"when":"sometimes"}', '{"when":["never"]}', '{}', 'null', 'not json']) {
      const r = await put(bad)
      expect([r.status, await r.json()], bad).toEqual([400, { error: '⟦mobile.badRequest⟧{}' }])
    }
    expect(push.setWhen).not.toHaveBeenCalled()
    push.setWhen.mockImplementation(() => push.when.mockReturnValue({ when: 'never', choices: ['always', 'never'] }))
    const ok = await put('{"when":"never"}')
    expect([ok.status, await ok.json()]).toEqual([200, { when: 'never', choices: ['always', 'never'] }])
    expect(push.setWhen).toHaveBeenCalledWith(deviceId, 'never')
    expect((await call('DELETE', '/api/push/when', auth(token))).status).toBe(405)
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


describe('GET /api/widget', () => {
  const item = { key: 'ask:1', kind: 'ask', title: 'Which one?', who: 'kira', at: 1_700_000_000, summary: 'NOT FOR THE WIDGET', ask: { askId: '1', question: 'Which one?', why: 'SECRET', expectsAnswer: true, profile: 'kira' } }
  const get = (headers: Record<string, string>, init: RequestInit = {}) => fetch(`${base}/api/widget`, { ...init, headers })

  it('without a session is 401, and 403 without the owner on the tailnet', async () => {
    const snapshot = vi.fn(() => ({ conn: null, inbox: [item] }))
    await start({ snapshot })
    expect((await get({ 'Tailscale-User-Login': OWNER })).status).toBe(401)
    expect((await get(auth('nope'))).status).toBe(401)
    expect((await get({ Authorization: `Bearer ${pair().token}` })).status).toBe(403)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('gives what waits, with the bots\' own names and nothing more', async () => {
    await start({ snapshot: () => ({ conn: null, inbox: [item, { ...item, key: 'd', kind: 'done' }] }), botName: (id) => `Bot ${id}` })
    const { token } = pair()
    const before = Math.floor(Date.now() / 1000)
    const r = await get(auth(token))
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('no-store')
    const body = (await r.json()) as { at: number }
    expect(body).toEqual({
      v: 1, at: expect.any(Number), count: 1,
      items: [{ key: 'ask:1', title: 'Which one?', who: 'Bot kira', kind: 'ask', at: 1_700_000_000, url: '/#/inbox/ask%3A1' }]
    })
    expect(body.at).toBeGreaterThanOrEqual(before)
    expect(body.at).toBeLessThanOrEqual(Date.now() / 1000)
    expect((await get(auth(token), { method: 'POST' })).status).toBe(405)
  })

  it('reads the name of a bot once for a request, and again for the next', async () => {
    const botName = vi.fn((id: string) => `Bot ${id}`)
    const inbox = [item, { ...item, key: 'b' }, { ...item, key: 'c', who: 'mira' }]
    await start({ snapshot: () => ({ conn: null, inbox }), botName })
    const { token } = pair()
    const body = (await (await get(auth(token))).json()) as { items: { who: string }[] }
    expect(body.items.map((i) => i.who).sort()).toEqual(['Bot kira', 'Bot kira', 'Bot mira'])
    expect(botName.mock.calls.map(([id]) => id).sort()).toEqual(['kira', 'mira'])
    await get(auth(token))
    expect(botName).toHaveBeenCalledTimes(4)
  })

  it("app-made titles are in the owner's language", async () => {
    const speak = (lang: 'hu' | 'en') => setCurrentPrefs({ languageResolved: () => lang } as unknown as Prefs)
    speak('hu')
    try {
      await start({ snapshot: () => ({ conn: null, inbox: [{ key: 'e', kind: 'engine', title: 'x', titleKey: 'inbox.sender.engine', who: 'engine', at: 1 }] }) })
      const body = (await (await get(auth(pair().token))).json()) as { items: { title: string; who: string }[] }
      expect(body.items).toMatchObject([{ title: 'Motor', who: 'Motor' }])
    } finally {
      speak('en')
    }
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

describe('the public listener opens and closes while the bridge runs', { timeout: 60_000 }, () => {
  const ORIGIN = 'https://mac.tail1234.ts.net:10000'
  const FROM = { 'X-Forwarded-For': '198.51.100.7' }
  let keys: BridgeAuth
  let door: string

  beforeEach(async () => {
    keys = createBridgeAuth({ id: 'm1', devices, origins: () => [ORIGIN] })
    await start({ auth: keys, clientIpFrom: 'funnel', helloTimeoutMs: 60_000, revokeGraceMs: 50 })
  })

  const open = async (port = 0): Promise<number> => {
    const p = await bridge!.openPublic(port)
    door = `http://127.0.0.1:${p}`
    return p
  }
  const ping = async (port: number): Promise<number | 'refused'> => fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { ...FROM, connection: 'close' } }).then((r) => r.status, () => 'refused')

  /** A paired phone's session token. */
  function session(): { deviceId: string; token: string } {
    const key = newMacDeviceKey()
    const { id } = devices.addKeyDevice({ name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey })
    const { nonce } = keys.sessions.challenge(id)
    return { deviceId: id, token: keys.sessions.session({ deviceId: id, nonce, origin: ORIGIN, sig: signWithMacKey(key.privateKey, signedText(ORIGIN, id, nonce)) })!.token }
  }

  async function listening(url: string, headers: Record<string, string>, token: string, visible = false) {
    const ws = new WebSocket(`${url.replace('http', 'ws')}/api/events`, { headers })
    const got: { type?: string; channel?: string }[] = []
    ws.on('message', (d) => got.push(JSON.parse(String(d))))
    ws.on('error', () => undefined)
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token, visible }))
    await waitFor(() => got.filter((m) => m.channel).length >= 2)
    return { ws, got, closed, pushes: () => got.filter((m) => m.channel === 'chatEvent').length }
  }

  it('closePublic ends the public socket, the tailnet one gets the next push, and openPublic works again', async () => {
    const port = await open()
    expect(bridge!.publicPort).toBe(port)
    const a = session()
    const b = session()
    const out = await listening(door, FROM, a.token, true)
    const home = await listening(base, { 'Tailscale-User-Login': OWNER }, b.token)
    expect(bridge!.anyVisible()).toBe(true)
    await bridge!.closePublic()
    expect(await out.closed).toBe(1001)
    expect(bridge!.publicPort).toBeNull()
    expect(bridge!.anyVisible()).toBe(false)
    expect(chat.clientGone.mock.calls).toEqual([[`device:${a.deviceId}`]])
    expect(await ping(port)).toBe('refused')
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => home.pushes() === 1)
    expect(home.ws.readyState).toBe(WebSocket.OPEN)
    expect(out.pushes()).toBe(0)
    // The same port again, and the same session.
    expect(await open(port)).toBe(port)
    expect(bridge!.publicPort).toBe(port)
    const again = await listening(door, FROM, a.token)
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => again.pushes() === 1 && home.pushes() === 2)
    again.ws.terminate()
    home.ws.terminate()
  })

  it('closePublic waits for nobody: a silent connection, one without a hello and a phone that never answers the close', async () => {
    const port = await open()
    const raw = net.connect(port, '127.0.0.1')
    raw.on('error', () => undefined)
    const rawGone = new Promise((r) => raw.once('close', r))
    await new Promise((r) => raw.once('connect', r))
    const waiting = new WebSocket(`${door.replace('http', 'ws')}/api/events`, { headers: FROM })
    const waitingGone = new Promise<number>((r) => waiting.once('close', (c) => r(c)))
    await new Promise((r) => waiting.once('open', r))
    const stuck = await listening(door, FROM, session().token)
    ;(stuck.ws as unknown as { _socket: net.Socket })._socket.pause()
    await bridge!.closePublic()
    expect(await waitingGone).toBe(1001)
    await rawGone
    stuck.ws.terminate()
  })

  it('a phone that goes on talking while its socket ends is not listened to', async () => {
    await open()
    const { token } = session()
    const ws = new WebSocket(`${door.replace('http', 'ws')}/api/events`, { headers: FROM })
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
    await new Promise((r) => ws.once('open', r))
    const closing = bridge!.closePublic()
    ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    const seen: boolean[] = []
    const look = setInterval(() => seen.push(bridge!.anyVisible()), 1)
    await closing
    clearInterval(look)
    expect(await closed).toBe(1001)
    expect(seen).not.toContain(true)
    expect(chat.clientGone).not.toHaveBeenCalled()
  })

  it('closePublic ends a transcription that came in there, and leaves the one over Tailscale', async () => {
    const signals: AbortSignal[] = []
    const finish: ((v: string) => void)[] = []
    handlers[IPC.dictationTranscribe] = vi.fn((_pcm: Uint8Array, gone: AbortSignal) => (signals.push(gone), new Promise((ok, no) => (finish.push(ok), gone.addEventListener('abort', () => no(gone.reason))))))
    await open()
    const { token } = session()
    const say = (url: string, headers: Record<string, string>, signal?: AbortSignal) =>
      fetch(`${url}/api/rpc/dictationTranscribe`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body: '{"args":[{"$bytes":"AAA="}]}', signal }).then((r) => r.json(), () => 'cut off')
    const home = say(base, { 'Tailscale-User-Login': OWNER })
    await vi.waitFor(() => expect(signals).toHaveLength(1), 30_000)
    // A phone that stops waiting ends its own here too.
    const off = new AbortController()
    const gaveUp = say(door, FROM, off.signal)
    await vi.waitFor(() => expect(signals).toHaveLength(2), 30_000)
    off.abort()
    await vi.waitFor(() => expect(signals[1].aborted).toBe(true), 30_000)
    await gaveUp
    const out = say(door, FROM)
    await vi.waitFor(() => expect(signals).toHaveLength(3), 30_000)
    expect(signals[2].aborted).toBe(false)
    await bridge!.closePublic()
    expect(signals[2].aborted).toBe(true)
    expect(await out).toBe('cut off')
    expect(signals[0].aborted).toBe(false)
    finish[0]('Hello.')
    expect(await home).toEqual({ ok: true, value: 'Hello.' })
  })

  it.each(['closePublic', 'dropPublic'] as const)('a request whose body is still on its way does nothing after %s', async (end) => {
    await open()
    const { code } = devices.startPairing()
    const body = JSON.stringify({ code, name: 'x', kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey })
    const raw = net.connect(Number(new URL(door).port), '127.0.0.1')
    raw.on('error', () => undefined)
    const gone = new Promise((r) => raw.once('close', r))
    raw.write(`POST /api/auth/pair HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.100.7\r\nExpect: 100-continue\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, -1)}`)
    await new Promise((r) => raw.once('data', r)) // 100: it has begun
    const closing = bridge![end]()
    raw.write(body.slice(-1))
    await closing
    await gone
    expect(devices.list()).toHaveLength(0)
  })

  it.each(['closePublic', 'dropPublic'] as const)('nor does one whose body had just arrived (%s)', async (end) => {
    await open()
    const { token } = session()
    const one = (key: string) => `POST /api/rpc/${key} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.100.7\r\nAuthorization: Bearer ${token}\r\nContent-Length: 11\r\n\r\n{"args":[]}`
    // Both are read in one go; the first closes the door before the second has begun.
    handlers[IPC.inbox] = vi.fn(async () => void bridge![end]())
    const raw = net.connect(Number(new URL(door).port), '127.0.0.1')
    raw.on('error', () => undefined)
    const gone = new Promise((r) => raw.once('close', r))
    raw.write(one('inbox') + one('chatOpen'))
    await gone
    await bridge!.closePublic()
    expect(handlers[IPC.inbox]).toHaveBeenCalledOnce()
    expect(chat.open).not.toHaveBeenCalled()
  })

  it('a file that is being sent is let go when the caller is cut off', async () => {
    fs.writeFileSync(path.join(staticDir, 'assets', 'big.js'), Buffer.alloc(30 * 1024 * 1024, 32))
    const made = vi.spyOn(fs, 'createReadStream')
    await open()
    const raw = net.connect(Number(new URL(door).port), '127.0.0.1')
    raw.on('error', () => undefined)
    raw.write('GET /assets/big.js HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.100.7\r\n\r\n')
    await new Promise((r) => raw.once('readable', r))
    const file = made.mock.results[0].value as fs.ReadStream
    made.mockRestore()
    expect(file.closed).toBe(false)
    await bridge!.closePublic()
    await waitFor(() => file.closed)
    raw.destroy()
  })

  it('dropPublic ends what came in there, and it goes on listening', async () => {
    const port = await open()
    const { token } = session()
    const out = await listening(door, FROM, token)
    bridge!.dropPublic()
    expect(await out.closed).toBe(1001)
    expect(bridge!.publicPort).toBe(port)
    expect(await ping(port)).toBe(200)
    const again = await listening(door, FROM, token)
    await bridge!.closePublic()
    expect(await again.closed).toBe(1001)
    bridge!.dropPublic() // nothing to end
  })

  it('openPublic while it is open is refused and changes nothing', async () => {
    const port = await open()
    await expect(bridge!.openPublic(0)).rejects.toThrow(/is open/)
    expect(bridge!.publicPort).toBe(port)
    expect(await ping(port)).toBe(200)
    await bridge!.closePublic()
    const both = await Promise.allSettled([bridge!.openPublic(port), bridge!.openPublic(port)])
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(await ping(port)).toBe(200)
  })

  it('closePublic while it is closed does nothing; twice at once ends it once', async () => {
    await bridge!.closePublic()
    const port = await open()
    await Promise.all([bridge!.closePublic(), bridge!.closePublic()])
    await bridge!.closePublic()
    expect(await ping(port)).toBe('refused')
    expect(await ping(bridge!.port)).toBe(200)
  })

  it('closePublic while it opens: the opening fails and nothing listens', async () => {
    const port = await open()
    await bridge!.closePublic()
    const opening = bridge!.openPublic(port)
    const failed = expect(opening).rejects.toThrow(/closed while it opened/)
    await bridge!.closePublic()
    await failed
    expect(bridge!.publicPort).toBeNull()
    expect(await ping(port)).toBe('refused')
    expect(await open(port)).toBe(port)
  })

  it('an opening that waits for the last one to end goes on, unless it is closed again', async () => {
    const port = await open()
    const ended = bridge!.closePublic()
    expect(await bridge!.openPublic(port)).toBe(port)
    await ended
    expect(await ping(port)).toBe(200)
    void bridge!.closePublic()
    const opening = expect(bridge!.openPublic(port)).rejects.toThrow(/closed while it opened/)
    await bridge!.closePublic()
    await opening
    expect(await ping(port)).toBe('refused')
  })

  it('close() while it opens, and openPublic after close()', async () => {
    const port = await open()
    await bridge!.closePublic()
    const opening = expect(bridge!.openPublic(port)).rejects.toThrow(/closed while it opened/)
    await bridge!.close()
    await opening
    expect(await ping(port)).toBe('refused')
    expect(await ping(bridge!.port)).toBe('refused')
    await expect(bridge!.openPublic(port)).rejects.toThrow(/bridge is closed/)
  })

  it('close() closes both', async () => {
    const port = await open()
    await bridge!.close()
    expect(await ping(port)).toBe('refused')
    expect(await ping(bridge!.port)).toBe('refused')
    expect(bridge!.publicPort).toBeNull()
  })

  it('a port in use: openPublic fails, the tailnet listener goes on, and a free port works after', async () => {
    const home = await listening(base, { 'Tailscale-User-Login': OWNER }, session().token)
    const other = http.createServer((_q, r) => r.writeHead(418).end())
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()))
    const taken = (other.address() as net.AddressInfo).port
    await expect(bridge!.openPublic(taken)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(bridge!.publicPort).toBeNull()
    expect(await ping(taken)).toBe(418)
    await new Promise((r) => other.close(r))
    expect(await open(taken)).toBe(taken)
    broadcaster.send(IPC.chatEvent, { type: 't' })
    await waitFor(() => home.pushes() === 1)
    home.ws.terminate()
  })

  it('a publicPort in use at the start fails the start, as before, and leaves no listener', async () => {
    const taken = await open()
    const free = http.createServer()
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', () => r()))
    const port = (free.address() as net.AddressInfo).port
    await new Promise((r) => free.close(r))
    const sinks = broadcaster.sinks.size
    await expect(startBridge({ handlers, devices, broadcaster, chat: chat as unknown as BridgeOpts['chat'], snapshot: () => ({ conn: null, inbox: null }), staticDir, ownerLogin: () => OWNER, devMode: false, port, auth: keys, publicPort: taken })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(await ping(port)).toBe('refused')
    expect(broadcaster.sinks.size).toBe(sinks)
  })
})

describe('documents over the bridge', () => {
  const A = '/docs/a.md'
  const B = '/docs/b.md'
  let watch: ReturnType<typeof vi.fn<(p: string) => Promise<void>>>
  let unwatch: ReturnType<typeof vi.fn<(p: string) => void>>

  beforeEach(() => {
    watch = vi.fn(async (_p: string) => undefined)
    unwatch = vi.fn((_p: string) => undefined)
    handlers[IPC.docWatch] = watch
    handlers[IPC.docUnwatch] = unwatch
  })

  async function phone(token: string) {
    const c = connect()
    await c.opened
    c.ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await waitFor(() => c.messages.length >= 2)
    return c
  }
  const docMsgs = (c: { messages: Msg[] }) => c.messages.filter((m) => m.channel === 'docChanged' || m.channel === 'docPresence')
  const ok = async (r: Response) => {
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true })
  }

  it('a change is pushed to the device that watches the path, not to the other', async () => {
    await start()
    const one = pair()
    const two = pair()
    const a = await phone(one.token)
    const b = await phone(two.token)
    await ok(await rpc('docWatch', [A], auth(one.token)))
    await ok(await rpc('docWatch', [B], auth(two.token)))
    expect(watch).toHaveBeenCalledTimes(2)
    broadcaster.send(IPC.docChanged, { path: A, text: 'x', hash: 'h', at: 1 })
    broadcaster.send(IPC.docPresence, { path: A, bot: 'writer' })
    await waitFor(() => docMsgs(a).length === 2)
    // A path that nobody watches reaches nobody; the other phone hears of its own path only.
    broadcaster.send(IPC.docChanged, { path: '/docs/c.md', text: 'y', hash: 'h', at: 2 })
    broadcaster.send(IPC.docChanged, { path: B, text: 'z', hash: 'h', at: 3 })
    await waitFor(() => docMsgs(b).length === 1)
    await new Promise((r) => setTimeout(r, 20))
    expect(docMsgs(a).map((m) => m.channel)).toEqual(['docChanged', 'docPresence'])
    expect(docMsgs(b)).toEqual([{ channel: 'docChanged', args: [{ path: B, text: 'z', hash: 'h', at: 3 }] }])
    a.ws.close(); b.ws.close()
  })

  it('two watches and one unwatch keep it', async () => {
    await start()
    const { token } = pair()
    const c = await phone(token)
    await ok(await rpc('docWatch', [A], auth(token)))
    await ok(await rpc('docWatch', [A], auth(token)))
    await ok(await rpc('docUnwatch', [A], auth(token)))
    expect(unwatch).toHaveBeenCalledTimes(1)
    broadcaster.send(IPC.docChanged, { path: A, text: 'x', hash: 'h', at: 1 })
    await waitFor(() => docMsgs(c).length === 1)
    await ok(await rpc('docUnwatch', [A], auth(token)))
    expect(unwatch).toHaveBeenCalledTimes(2)
    broadcaster.send(IPC.docChanged, { path: A, text: 'y', hash: 'h', at: 2 })
    await new Promise((r) => setTimeout(r, 20))
    expect(docMsgs(c)).toHaveLength(1)
    c.ws.close()
  })

  it("the last socket's close calls docUnwatch for what is left", async () => {
    await start()
    const { token } = pair()
    const page = await phone(token)
    const native = await phone(token)
    await ok(await rpc('docWatch', [A], auth(token)))
    await ok(await rpc('docWatch', [A], auth(token)))
    await ok(await rpc('docWatch', [B], auth(token)))
    page.ws.close()
    await page.closed
    await new Promise((r) => setTimeout(r, 20))
    expect(unwatch).not.toHaveBeenCalled()
    native.ws.close()
    await waitFor(() => unwatch.mock.calls.length === 3)
    expect(unwatch.mock.calls.map((x) => x[0]).sort()).toEqual([A, A, B])
    // Nothing is left to end twice.
    await new Promise((r) => setTimeout(r, 20))
    expect(unwatch).toHaveBeenCalledTimes(3)
  })

  it("a revoked device's watches end", async () => {
    await start()
    const { token, deviceId } = pair()
    const c = await phone(token)
    await ok(await rpc('docWatch', [A], auth(token)))
    devices.revoke(deviceId)
    await c.closed
    await waitFor(() => unwatch.mock.calls.length === 1)
    expect(unwatch).toHaveBeenCalledWith(A)
  })

  it('a watch of a device with no socket ends after two heartbeats', async () => {
    await start({ heartbeatMs: 20 })
    const { token } = pair()
    await ok(await rpc('docWatch', [A], auth(token)))
    await waitFor(() => unwatch.mock.calls.length === 1)
    expect(unwatch).toHaveBeenCalledWith(A)
  })

  it('a watch the service refuses is not counted', async () => {
    await start()
    const { token } = pair()
    const c = await phone(token)
    watch.mockRejectedValueOnce(new Error('⟦docs.outside⟧{}'))
    expect(await (await rpc('docWatch', ['/etc/passwd'], auth(token))).json()).toMatchObject({ ok: false })
    c.ws.close()
    await c.closed
    await new Promise((r) => setTimeout(r, 20))
    expect(unwatch).not.toHaveBeenCalled()
  })

  it('docUnwatch of a path the device does not watch does nothing', async () => {
    await start()
    const { token } = pair()
    const c = await phone(token)
    // The desktop's own watch of A must not be ended by a phone.
    await ok(await rpc('docUnwatch', [A], auth(token)))
    expect(unwatch).not.toHaveBeenCalled()
    c.ws.close()
  })

  /** A real documents service whose places reach the whole home folder, as on the Mac; the phone's folder is `docs`. */
  async function realDocs(folders?: (home: string, docs: string) => string[]) {
    const { createDocsService } = await import('../docs/service')
    const { docsHandlers } = await import('../docs/ipc')
    const home = path.join(tmp, 'home')
    const docs = path.join(home, 'Documents', 'Nisso')
    const loose = path.join(home, 'Loose')
    const outside = path.join(tmp, 'outside')
    for (const d of [docs, loose, outside]) fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(outside, 'secret.md'), 'x')
    fs.writeFileSync(path.join(loose, 'other.md'), 'z')
    fs.writeFileSync(path.join(docs, 'note.md'), 'y')
    const trashed: string[] = []
    const places = async () => [{ label: 'Docs', path: docs }, { label: 'Home', path: home }]
    const svc = createDocsService({ home, dataDir: path.join(tmp, 'data'), places, trash: async (p) => void trashed.push(p) })
    Object.assign(handlers, docsHandlers(svc, { places }))
    await start({ docFolders: () => (folders ? folders(home, docs) : [docs]) })
    const { token } = pair()
    const call = async (key: string, args: unknown[]) => (await (await rpc(key, args, auth(token))).json()) as { ok: boolean; value?: unknown; error?: string }
    return { svc, home, docs, loose, outside, trashed, call }
  }

  it('the phone asks whether this machine has documents: yes with the service, no on a headless server', async () => {
    const d = await realDocs()
    expect(await d.call('docsAvailable', [])).toEqual({ ok: true, value: true })
    d.svc.stop()
    await bridge!.close()
    // A server without a screen has no documents, whatever its table says.
    await start({ headless: true })
    const { token } = pair()
    expect(await (await rpc('docsAvailable', [], auth(token))).json()).toEqual({ ok: true, value: false })
  })

  it('docTrash of a path outside the document folders, or of a place itself, is refused', async () => {
    const d = await realDocs()
    for (const p of [path.join(d.outside, 'secret.md'), d.docs, `${d.docs}/../../../../outside/secret.md`]) {
      const r = await d.call('docTrash', [[p]])
      expect(r.ok, p).toBe(false)
      expect(r.error, p).toMatch(/docs\.(outside|invalidPath)/)
    }
    expect(d.trashed).toEqual([])
    d.svc.stop()
  })

  it('a phone rename/move/trash under ~ but outside the document folders is refused', async () => {
    const d = await realDocs()
    const other = path.join(d.loose, 'other.md')
    for (const [key, args] of [
      ['docRename', [other, 'renamed.md']],
      ['docMove', [[other], d.home]],
      ['docTrash', [[other]]],
      ['docWrite', [other, 'new', null]],
      ['docCreate', [d.loose, 'New']],
      ['docMkdir', [d.home, 'made']]
    ] as const) {
      const r = await d.call(key, args as unknown as unknown[])
      expect(r, key).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    }
    expect(d.trashed).toEqual([])
    expect(fs.readFileSync(other, 'utf8')).toBe('z')
    expect(fs.existsSync(path.join(d.loose, 'renamed.md'))).toBe(false)
    expect(fs.readdirSync(d.loose)).toEqual(['other.md'])
    expect(fs.existsSync(path.join(d.home, 'made'))).toBe(false)
    d.svc.stop()
  })

  it('docsPlaces tells the phone which places are document folders (where it may write)', async () => {
    const d = await realDocs()
    const r = await d.call('docsPlaces', [])
    expect(r.value).toEqual([
      { label: 'Docs', path: d.docs, docs: true },
      { label: 'Home', path: d.home, docs: false }
    ])
    d.svc.stop()
  })

  it('docOpen of a Markdown file outside the document folders answers it read-only, saying why', async () => {
    const d = await realDocs()
    const other = await d.call('docOpen', [path.join(d.loose, 'other.md')])
    expect(other.ok).toBe(true)
    expect(other.value).toMatchObject({ text: 'z', readOnly: true, notice: '⟦docs.outside⟧{}' })
    const note = await d.call('docOpen', [path.join(d.docs, 'note.md')])
    expect(note.value).toMatchObject({ text: 'y' })
    expect((note.value as { readOnly?: boolean }).readOnly).toBeFalsy()
    d.svc.stop()
  })

  it('a move from a document folder to outside is refused', async () => {
    const d = await realDocs()
    const note = path.join(d.docs, 'note.md')
    expect(await d.call('docMove', [[note], d.loose])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    // Nor into it from outside, nor by a rename that names another folder.
    expect(await d.call('docMove', [[path.join(d.loose, 'other.md')], d.docs])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    expect((await d.call('docRename', [note, '../../Loose/x.md'])).ok).toBe(false)
    expect(fs.existsSync(note)).toBe(true)
    d.svc.stop()
  })

  it('inside the document folders it works', async () => {
    const d = await realDocs()
    const created = await d.call('docCreate', [d.docs, 'Plan'])
    expect(created.ok).toBe(true)
    const dir = await d.call('docMkdir', [d.docs, 'sub'])
    expect(dir.ok).toBe(true)
    const moved = await d.call('docMove', [[created.value as string], dir.value as string])
    expect(moved.ok).toBe(true)
    const renamed = await d.call('docRename', [(moved.value as string[])[0], 'Plan two.md'])
    expect(renamed.ok).toBe(true)
    expect(await d.call('docTrash', [[path.join(d.docs, 'note.md')]])).toMatchObject({ ok: true })
    expect(d.trashed).toEqual([path.join(d.docs, 'note.md')])
    d.svc.stop()
  })

  it('a phone save with a base hash to a document that is no longer there writes nothing and says it is gone', async () => {
    const d = await realDocs()
    const p = path.join(d.docs, 'note.md')
    const f = (await d.call('docOpen', [p])).value as { hash: string }
    fs.rmSync(p)
    expect(await d.call('docWrite', [p, 'typed offline', f.hash])).toMatchObject({ ok: false, error: '⟦docs.gone⟧{}' })
    expect(fs.existsSync(p)).toBe(false)
    // A new document (no base) is still made.
    expect(await d.call('docWrite', [path.join(d.docs, 'new.md'), 'x', null])).toMatchObject({ ok: true })
    d.svc.stop()
  })

  it('without document folders a phone writes no document', async () => {
    await start()
    const { token } = pair()
    handlers[IPC.docWrite] = vi.fn()
    const r = await (await rpc('docWrite', ['/docs/a.md', 'x', null], auth(token))).json()
    expect(r).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    expect(handlers[IPC.docWrite]).not.toHaveBeenCalled()
  })

  it('with nested document folders the inner one cannot be renamed, moved or trashed', async () => {
    const d = await realDocs((home, docs) => [home, docs])
    expect(await d.call('docTrash', [[d.docs]])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    expect(await d.call('docRename', [d.docs, 'Gone'])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    expect(await d.call('docMove', [[d.docs], d.loose])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    // Nor a folder that holds one.
    expect(await d.call('docTrash', [[path.dirname(d.docs)]])).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    expect(d.trashed).toEqual([])
    expect(fs.existsSync(d.docs)).toBe(true)
    // What is below the outer folder only is still the phone's.
    expect(await d.call('docTrash', [[path.join(d.loose, 'other.md')]])).toMatchObject({ ok: true })
    d.svc.stop()
  })

  it('a path whose symlinks cannot be resolved is outside, not an error of the bridge', async () => {
    const d = await realDocs()
    // note.md is a file: resolving below it fails with ENOTDIR.
    const r = await rpc('docWrite', [path.join(d.docs, 'note.md', 'x'), 'x', null], auth(pair().token))
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    d.svc.stop()
  })

  it('a phone can rename, move and trash a subfolder inside a document folder', async () => {
    const d = await realDocs()
    const a = await d.call('docMkdir', [d.docs, 'a'])
    const b = await d.call('docMkdir', [d.docs, 'b'])
    expect(a.ok && b.ok).toBe(true)
    const renamed = await d.call('docRename', [a.value as string, 'c'])
    expect(renamed).toMatchObject({ ok: true, value: path.join(d.docs, 'c') })
    const moved = await d.call('docMove', [[path.join(d.docs, 'c')], b.value as string])
    expect(moved).toMatchObject({ ok: true, value: [path.join(d.docs, 'b', 'c')] })
    expect(await d.call('docTrash', [[path.join(d.docs, 'b')]])).toMatchObject({ ok: true })
    expect(d.trashed).toEqual([path.join(d.docs, 'b')])
    d.svc.stop()
  })

  it('a symlink inside a document folder that points outside is refused for a write', async () => {
    const d = await realDocs()
    fs.symlinkSync(d.loose, path.join(d.docs, 'link'))
    fs.symlinkSync(path.join(d.loose, 'other.md'), path.join(d.docs, 'other-link.md'))
    for (const [key, args] of [
      ['docWrite', [path.join(d.docs, 'link', 'other.md'), 'new', null]],
      ['docCreate', [path.join(d.docs, 'link'), 'New']],
      ['docTrash', [[path.join(d.docs, 'link', 'other.md')]]],
      ['docMove', [[path.join(d.docs, 'note.md')], path.join(d.docs, 'link')]],
      ['docWrite', [path.join(d.docs, 'other-link.md'), 'new', null]]
    ] as const) {
      const r = await d.call(key, args as unknown as unknown[])
      expect(r, key).toMatchObject({ ok: false, error: '⟦docs.outside⟧{}' })
    }
    expect(fs.readFileSync(path.join(d.loose, 'other.md'), 'utf8')).toBe('z')
    expect(fs.readdirSync(d.loose)).toEqual(['other.md'])
    expect(d.trashed).toEqual([])
    d.svc.stop()
  })
})
