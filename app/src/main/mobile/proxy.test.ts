// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { createBroadcaster } from '../broadcast'
import type { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { encodeError } from '../../shared/i18n/errors'
import { DeviceStore } from './devices'
import { createGuestProxy } from './proxy'
import { startBridge, type BridgeOpts } from './server'

const OWNER = 'owner@example.com'
function memFile(): StateFile {
  let v: unknown = null
  return { read: (f: unknown) => v ?? f, write: (x: unknown) => void (v = x) } as unknown as StateFile
}

let tmp: string
const bridges: { close(): Promise<void> }[] = []
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-proxy-'))
  fs.writeFileSync(path.join(tmp, 'mobile.html'), '<!doctype html>')
})
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function bridge(devices: DeviceStore, over: Partial<BridgeOpts>, inbox: unknown) {
  const b = await startBridge({
    handlers: { [IPC.inbox]: vi.fn(async () => inbox) },
    devices,
    broadcaster: createBroadcaster(() => []),
    chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: { server: 'up' }, inbox }),
    staticDir: tmp,
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    helloTimeoutMs: 200,
    ...over
  })
  bridges.push(b)
  return b
}

const tsHeader = { 'Tailscale-User-Login': OWNER }

describe('guest proxy', () => {
  it('guest proxies rpc and events to the home', async () => {
    const homeDevices = new DeviceStore(memFile())
    const { code } = homeDevices.startPairing()
    const { token } = homeDevices.exchange(code, 'iPhone')!
    // On the VPS, tailscale serve sets the owner header for the guest's request; here the home skips gate 1.
    const home = await bridge(homeDevices, { devMode: true }, [{ key: 'from-home' }])
    const homeUrl = `http://127.0.0.1:${home.port}`
    // The guest knows no device at all: the home checks the token exactly as today.
    const guest = await bridge(new DeviceStore(memFile()), { proxy: createGuestProxy({ homeUrl: () => homeUrl, fetch, wsConnect: (url, headers) => new WebSocket(url, { headers }) }) }, [{ key: 'from-guest' }])
    const g = `http://127.0.0.1:${guest.port}`

    const ok = await fetch(`${g}/api/rpc/inbox`, { method: 'POST', headers: { ...tsHeader, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ args: [] }) })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, value: [{ key: 'from-home' }] })

    const bad = await fetch(`${g}/api/rpc/inbox`, { method: 'POST', headers: { ...tsHeader, Authorization: 'Bearer nope', 'Content-Type': 'application/json' }, body: JSON.stringify({ args: [] }) })
    expect(bad.status).toBe(401)
    // Gate 1 still runs on the guest.
    const noTs = await fetch(`${g}/api/rpc/inbox`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{"args":[]}' })
    expect(noTs.status).toBe(403)

    const ws = new WebSocket(`ws://127.0.0.1:${guest.port}/api/events`, { headers: tsHeader })
    const msgs: { type?: string; channel?: string; args?: unknown[] }[] = []
    await new Promise<void>((done, fail) => {
      ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, visible: true })))
      ws.on('message', (d) => {
        msgs.push(JSON.parse(String(d)))
        if (msgs.some((m) => m.channel === 'inboxChanged')) done()
      })
      ws.on('error', fail)
    })
    expect(msgs[0]).toEqual({ type: 'ready' })
    expect(msgs.find((m) => m.channel === 'inboxChanged')!.args).toEqual([[{ key: 'from-home' }]])
    ws.close()

    // The WS also refuses without gate 1 on the guest.
    const blocked = new WebSocket(`ws://127.0.0.1:${guest.port}/api/events`)
    const status = await new Promise<number>((done) => blocked.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0)))
    expect(status).toBe(403)
  })

  it('guest without a reachable home answers 503 with the localized code', async () => {
    const guest = await bridge(
      new DeviceStore(memFile()),
      { proxy: createGuestProxy({ homeUrl: () => 'http://127.0.0.1:9', fetch, wsConnect: (url, headers) => new WebSocket(url, { headers }) }) },
      []
    )
    const r = await fetch(`http://127.0.0.1:${guest.port}/api/rpc/inbox`, { method: 'POST', headers: { ...tsHeader, Authorization: 'Bearer x' }, body: '{"args":[]}' })
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: encodeError('homebase.homeUnreachable') })
    // A plain-http home off loopback is refused like a missing one.
    const plain = await bridge(new DeviceStore(memFile()), { proxy: createGuestProxy({ homeUrl: () => 'http://vps.ts.net', fetch, wsConnect: (url) => new WebSocket(url) }) }, [])
    const r3 = await fetch(`http://127.0.0.1:${plain.port}/api/rpc/inbox`, { method: 'POST', headers: { ...tsHeader, Authorization: 'Bearer x' }, body: '{"args":[]}' })
    expect(r3.status).toBe(503)
    await plain.close()
    const none = await bridge(new DeviceStore(memFile()), { proxy: createGuestProxy({ homeUrl: () => null, fetch, wsConnect: (url) => new WebSocket(url) }) }, [])
    const r2 = await fetch(`http://127.0.0.1:${none.port}/api/rpc/inbox`, { method: 'POST', headers: { ...tsHeader, Authorization: 'Bearer x' }, body: '{"args":[]}' })
    expect(r2.status).toBe(503)
  })

  it('forwards /api/auth/* with Authorization to the home, never answering from its own registry (spec https pairing §8.6)', async () => {
    const seen: { url: string; auth: string | null }[] = []
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') })
      return new Response('{"devices":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    const guest = await bridge(new DeviceStore(memFile()), { proxy: createGuestProxy({ homeUrl: () => 'https://vps.ts.net', fetch: fakeFetch, wsConnect: (url) => new WebSocket(url) }) }, [])
    const g = `http://127.0.0.1:${guest.port}`
    expect((await fetch(`${g}/api/auth/devices`, { headers: { ...tsHeader, Authorization: 'Bearer session' } })).status).toBe(200)
    await fetch(`${g}/api/auth/challenge`, { method: 'POST', headers: tsHeader, body: '{"deviceId":"0123456789abcdef"}' })
    expect(seen).toEqual([{ url: 'https://vps.ts.net/api/auth/devices', auth: 'Bearer session' }, { url: 'https://vps.ts.net/api/auth/challenge', auth: null }])
  })

  it('forwards only the request basics: no Tailscale identity, cookies or host', async () => {
    const seen: { url: string; headers: Headers }[] = []
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) })
      return new Response(JSON.stringify({ ok: true, value: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    const guest = await bridge(new DeviceStore(memFile()), { proxy: createGuestProxy({ homeUrl: () => 'https://vps.ts.net', fetch: fakeFetch, wsConnect: (url) => new WebSocket(url) }) }, [])
    await fetch(`http://127.0.0.1:${guest.port}/api/rpc/inbox?x=1`, { method: 'POST', headers: { ...tsHeader, Authorization: 'Bearer t', Cookie: 'a=b', 'Tailscale-User-Name': 'X' }, body: '{"args":[]}' })
    expect(seen[0].url).toBe('https://vps.ts.net/api/rpc/inbox?x=1')
    expect(seen[0].headers.get('authorization')).toBe('Bearer t')
    expect(seen[0].headers.get('cookie')).toBeNull()
    expect(seen[0].headers.get('tailscale-user-login')).toBeNull()
    expect(seen[0].headers.get('tailscale-user-name')).toBeNull()
  })
})
