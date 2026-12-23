// @vitest-environment node
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeHomeState } from '../core/homebase/state'
import { machineId } from '../core/homebase/machine-id'
import type { Engine } from '../main/engine/types'
import { listDir, readFile, setSensitiveDirs } from '../main/files/fs-service'
import { DeviceStore } from '../main/mobile/devices'
import { StateFile } from '../main/state-file'
import WebSocket from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fileSecretBox } from '../core/secret-box'
import { newPairSecrets, writeHubPair } from '../core/sync/pair'
import { loadMcpConfig } from '../main/mcp/config'
import { APP_NAMES } from '../shared/coexist'
import { startServer, staticDirOf } from './index'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})
function data(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'server-index-'))
  cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}

function fakeEngine(home: string) {
  const start = vi.fn(async () => undefined)
  const stop = vi.fn(async () => undefined)
  const engine: Engine = {
    mode: 'builtin',
    owned: true,
    home: () => home,
    profileDir: (p) => join(home, 'profiles', p),
    // Nothing listens here: the core only polls it in the background.
    baseUrl: async () => 'http://127.0.0.1:9',
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:9', bankId: null }),
    status: () => 'stopped',
    statusDetail: () => null,
    on: () => () => undefined,
    start,
    stop,
    restartBackend: async () => undefined,
    version: async () => ({}) as never,
    cli: async () => ({ code: 0, stdout: '', stderr: '' })
  }
  return { engine, start, stop }
}

/** The local address of every listening socket the server opened, via a connect probe from 127.0.0.1. */
function canConnect(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const s = net.connect({ port, host })
    s.once('connect', () => {
      s.destroy()
      done(true)
    })
    s.once('error', () => done(false))
  })
}

const PORTS = { HERMESAPP_BRIDGE_PORT: '0', HERMESAPP_MCP_PORT: '0' }

describe('staticDirOf', () => {
  it('the pack\'s own web UI first (brain-app/renderer), then the checkout\'s, and the env wins', () => {
    const d = fs.mkdtempSync(join(os.tmpdir(), 'static-'))
    try {
      expect(staticDirOf({}, join(d, 'server'))).toBe(join(d, 'renderer'))
      fs.mkdirSync(join(d, 'server', 'renderer'), { recursive: true })
      fs.writeFileSync(join(d, 'server', 'renderer', 'mobile.html'), '')
      expect(staticDirOf({}, join(d, 'server'))).toBe(join(d, 'server', 'renderer'))
      expect(staticDirOf({ HERMESAPP_STATIC_DIR: '/x' }, join(d, 'server'))).toBe('/x')
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('startServer', () => {
  it('starts on loopback only', async () => {
    const d = data()
    const listen = vi.spyOn(net.Server.prototype, 'listen')
    const { engine } = fakeEngine(join(d, 'engine', 'home'))
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    const hosts = listen.mock.calls.map((c) => (typeof c[0] === 'object' && c[0] !== null ? (c[0] as net.ListenOptions).host : c[1]))
    listen.mockRestore()
    expect(hosts.length).toBeGreaterThanOrEqual(2)
    for (const h of hosts) expect(h).toBe('127.0.0.1')
    expect(srv.ports.bridge).toBeGreaterThan(0)
    expect(srv.ports.mcp).toBeGreaterThan(0)
    expect(await canConnect(srv.ports.bridge, '127.0.0.1')).toBe(true)
    expect(await canConnect(srv.ports.mcp, '127.0.0.1')).toBe(true)
  })

  it('the home server starts the engine', async () => {
    const d = data()
    const { engine, start } = fakeEngine(join(d, 'engine', 'home'))
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("has no desk: a phone chooses between 'always' and 'never'", async () => {
    const d = data()
    const devices = new DeviceStore(new StateFile(join(d, 'mobile-devices.json')))
    const { token, deviceId } = devices.exchange(devices.startPairing().code, 'iPhone')!
    const srv = await startServer({ dataDir: d, env: { ...PORTS, HERMESAPP_OWNER_LOGIN: 'me@example.com' }, engine: fakeEngine(join(d, 'engine', 'home')).engine })
    cleanup.push(() => srv.stop())
    const call = async (init: RequestInit = {}) => {
      const r = await fetch(`http://127.0.0.1:${srv.ports.bridge}/api/push/when`, { ...init, headers: { 'Tailscale-User-Login': 'me@example.com', Authorization: `Bearer ${token}` } })
      return [r.status, ((await r.json()) as { when?: string }).when]
    }
    expect(await call()).toEqual([200, 'always'])
    expect(await call({ method: 'PUT', body: '{"when":"away"}' })).toEqual([400, undefined])
    expect(await call({ method: 'PUT', body: '{"when":"never"}' })).toEqual([200, 'never'])
    expect(devices.pushWhen(deviceId)).toBe('never')
  })

  it('serves the published apps to its phones: the list, and each page by ticket', async () => {
    const d = data()
    const dir = join(d, 'published-apps', 'report', 'v1')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'index.html'), 'hello')
    const app = { slug: 'report', title: 'Report', profile: 'default', createdAt: 1, updatedAt: 1, currentVersion: 1, versions: [{ n: 1, createdAt: 1, note: '', size: 4, files: 1 }] }
    fs.writeFileSync(join(d, 'published-apps.json'), JSON.stringify({ version: 1, apps: [app] }))
    const devices = new DeviceStore(new StateFile(join(d, 'mobile-devices.json')))
    const { token } = devices.exchange(devices.startPairing().code, 'iPhone')!
    const srv = await startServer({ dataDir: d, env: { ...PORTS, HERMESAPP_OWNER_LOGIN: 'me@example.com' }, engine: fakeEngine(join(d, 'engine', 'home')).engine })
    cleanup.push(() => srv.stop())
    const base = `http://127.0.0.1:${srv.ports.bridge}`
    const headers = { 'Tailscale-User-Login': 'me@example.com', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const rpc = async (name: string, args: unknown[]) => ((await (await fetch(`${base}/api/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify({ args }) })).json()) as { value: never }).value
    expect(await rpc('appsList', [])).toMatchObject([{ slug: 'report', url: null, installed: false }])
    const { path } = (await rpc('appTicket', ['report'])) as { path: string }
    expect(await (await fetch(base + path, { headers })).text()).toBe('hello')
  })

  it("the widget's list has the names the bots were given", async () => {
    const d = data()
    const home = join(d, 'engine', 'home')
    fs.mkdirSync(join(home, 'profiles', 'kira'), { recursive: true })
    fs.writeFileSync(join(home, 'profiles', 'kira', 'profile.yaml'), 'display_name: Kira B.\n')
    const at = Math.floor(Date.now() / 1000)
    fs.writeFileSync(join(d, 'state.json'), JSON.stringify({ v: 2, items: [{ key: 'kanban:a:1', kind: 'approval', title: 'Fix', who: 'kira', board: 'a', taskId: '1', at }] }))
    const devices = new DeviceStore(new StateFile(join(d, 'mobile-devices.json')))
    const { token } = devices.exchange(devices.startPairing().code, 'iPhone')!
    const srv = await startServer({ dataDir: d, env: { ...PORTS, HERMESAPP_OWNER_LOGIN: 'me@example.com' }, engine: fakeEngine(home).engine })
    cleanup.push(() => srv.stop())
    const r = await fetch(`http://127.0.0.1:${srv.ports.bridge}/api/widget`, { headers: { 'Tailscale-User-Login': 'me@example.com', Authorization: `Bearer ${token}` } })
    expect(await r.json()).toMatchObject({ v: 1, count: 1, items: [{ key: 'kanban:a:1', who: 'Kira B.', at }] })
  })

  it('a guest server does not start the engine', async () => {
    const d = data()
    machineId(d)
    writeHomeState(join(d, 'homebase'), { homeId: 'h-1', generation: 2, home: 'some-mac', since: 1, peers: [] })
    const { engine, start } = fakeEngine(join(d, 'engine', 'home'))
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    expect(start).not.toHaveBeenCalled()
    expect(srv.plan.engine).toBe(false)
    expect(srv.plan.background).toBe(false)
  })

  it('the file viewers of a phone never list or read the data dir', async () => {
    const d = data()
    cleanup.push(() => setSensitiveDirs([]))
    const { engine } = fakeEngine(join(d, 'engine', 'home'))
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    fs.writeFileSync(join(d, 'state.json'), '{}')
    fs.mkdirSync(join(d, 'sub'))
    const outside = data()
    fs.writeFileSync(join(outside, 'notes.txt'), 'x')
    fs.symlinkSync(d, join(outside, 'link'))
    for (const dir of [d, join(d, 'sub'), join(outside, 'link')]) expect(await listDir(dir, true), dir).toEqual({ entries: [], error: '⟦files.sensitive⟧{}' })
    expect(await readFile(join(d, 'state.json'))).toMatchObject({ error: '⟦files.sensitive⟧{}' })
    expect((await listDir(outside, true)).entries.map((e) => e.name)).toEqual(['link', 'notes.txt'])
    expect((await readFile(join(outside, 'notes.txt'))).text).toBe('x')
  })

  it('stop closes everything', async () => {
    const d = data()
    const { engine, stop } = fakeEngine(join(d, 'engine', 'home'))
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    const { bridge, mcp } = srv.ports
    await srv.stop()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await canConnect(bridge, '127.0.0.1')).toBe(false)
    expect(await canConnect(mcp, '127.0.0.1')).toBe(false)
    await srv.stop() // idempotent
  })

  it('starts the hands watch only on the home and only with a hands bot', async () => {
    const withHands = (d: string, bot: boolean) => {
      const home = join(d, 'engine', 'home')
      fs.mkdirSync(join(home, 'profiles', 'coder'), { recursive: true })
      if (bot) fs.writeFileSync(join(home, 'profiles', 'coder', 'config.yaml'), 'terminal:\n  backend: ssh\n')
      fs.writeFileSync(join(d, 'hands.json'), JSON.stringify({ macHost: 'mac', macUser: 'g', keyFile: '/k', localCdpPort: 9, forwards: [{ local: 9, remote: 9 }] }))
      return fakeEngine(home).engine
    }
    const a = data()
    const homeSrv = await startServer({ dataDir: a, env: { ...PORTS }, engine: withHands(a, true) })
    cleanup.push(() => homeSrv.stop())
    expect(homeSrv.handsWatch).toBe(true)
    // A bot of 0.4.0: its terminal on the Mac is gone, and it is still one that uses the Mac's browser.
    expect(JSON.parse(fs.readFileSync(join(a, 'hands.json'), 'utf8')).bots).toEqual(['coder'])
    if (process.platform !== 'darwin') expect(fs.readFileSync(join(a, 'engine', 'home', 'profiles', 'coder', 'config.yaml'), 'utf8')).not.toContain('ssh')

    const b = data()
    const noBot = await startServer({ dataDir: b, env: { ...PORTS }, engine: withHands(b, false) })
    cleanup.push(() => noBot.stop())
    expect(noBot.handsWatch).toBe(false)

    const c = data()
    machineId(c)
    writeHomeState(join(c, 'homebase'), { homeId: 'h-1', generation: 2, home: 'some-mac', since: 1, peers: [] })
    const guest = await startServer({ dataDir: c, env: { ...PORTS }, engine: withHands(c, true) })
    cleanup.push(() => guest.stop())
    expect(guest.handsWatch).toBe(false)
  })

  it('HERMESAPP_ENGINE=systemd runs the engine through systemd (the VPS units)', async () => {
    const d = data()
    const calls: string[][] = []
    const exec = async (file: string, args: string[]) => (calls.push([file, ...args]), { code: 0, stdout: '', stderr: '' })
    // C1: a fresh VPS (no home.json) is a guest: nothing starts.
    const fresh = await startServer({ dataDir: d, env: { ...PORTS, HERMESAPP_ENGINE: 'systemd' }, exec })
    expect(fresh.plan.engine).toBe(false)
    await fresh.stop()
    expect(calls).toEqual([])
    writeHomeState(join(d, 'homebase'), { homeId: 'h', generation: 1, home: machineId(d), since: 1, peers: [] })
    const srv = await startServer({ dataDir: d, env: { ...PORTS, HERMESAPP_ENGINE: 'systemd' }, exec })
    await vi.waitFor(() => expect(calls).toContainEqual(['sudo', '-n', '/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-gateway']))
    // A brain restart leaves the engine units running (go-guest stops them).
    await srv.stop()
    expect(calls.some((c) => c.includes('stop'))).toBe(false)
  })

  it("the VPS's own page turns dictation on and off there and hears of it", async () => {
    const d = data()
    const env = { ...PORTS, HERMESAPP_OWNER_LOGIN: 'owner@example.com' }
    const { code } = new DeviceStore(new StateFile(join(d, 'mobile-devices.json'))).startPairing()
    const srv = await startServer({ dataDir: d, env, engine: fakeEngine(join(d, 'engine', 'home')).engine })
    cleanup.push(() => srv.stop())
    const base = `127.0.0.1:${srv.ports.bridge}`
    const owner = { 'Tailscale-User-Login': 'owner@example.com' }
    const { token } = (await (await fetch(`http://${base}/api/pair`, { method: 'POST', headers: owner, body: JSON.stringify({ code, name: 'View' }) })).json()) as { token: string }
    const call = async (key: string, ...args: unknown[]) => (await fetch(`http://${base}/api/rpc/${key}`, { method: 'POST', headers: { ...owner, Authorization: `Bearer ${token}` }, body: JSON.stringify({ args }) })).json()
    const ws = new WebSocket(`ws://${base}/api/events`, { headers: owner })
    const pushed: { channel?: string; args?: unknown[] }[] = []
    ws.on('message', (m) => pushed.push(JSON.parse(String(m))))
    await new Promise((done) => ws.once('open', done))
    ws.send(JSON.stringify({ type: 'hello', token, visible: true }))
    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0))
    // The connection's state itself, not an empty one.
    await vi.waitFor(() => expect(pushed).toContainEqual({ channel: 'conn', args: [expect.objectContaining({ server: 'down' })] }))
    // Turning it on would download the model; turning it off goes the same way.
    const off = { state: 'off', bytes: 671_607_391 }
    expect(await call('dictationState')).toEqual({ ok: true, value: off })
    expect(await call('dictationMaySwitch')).toEqual({ ok: true, value: true })
    // Its documents are on the Mac.
    expect(await call('docsAvailable')).toEqual({ ok: true, value: false })
    expect(await call('dictationSetOn', false)).toEqual({ ok: true, value: off })
    await vi.waitFor(() => expect(pushed).toContainEqual({ channel: 'dictationChanged', args: [off] }))
    expect(await call('dictationTranscribe', { $bytes: 'AAA=' })).toEqual({ ok: false, error: '⟦dictation.notReady⟧{}' })
    ws.terminate()
  })

  it('a guest server forwards the phone to the home; the home answers itself', async () => {
    const env = { ...PORTS, HERMESAPP_OWNER_LOGIN: 'owner@example.com' }
    const headers = { 'Tailscale-User-Login': 'owner@example.com', Authorization: 'Bearer nope' }
    const g = data()
    machineId(g)
    // The home is unreachable here (nothing listens on port 9).
    writeHomeState(join(g, 'homebase'), { homeId: 'h-1', generation: 2, home: 'mac-1', since: 1, peers: [{ id: 'mac-1', kind: 'mac', name: 'Mac', tailnetName: 'mac', url: 'http://127.0.0.1:9' }] })
    const guest = await startServer({ dataDir: g, env, engine: fakeEngine(join(g, 'engine', 'home')).engine })
    cleanup.push(() => guest.stop())
    const r = await fetch(`http://127.0.0.1:${guest.ports.bridge}/api/rpc/inbox`, { method: 'POST', headers, body: '{"args":[]}' })
    expect(r.status).toBe(503)

    const h = data()
    const home = await startServer({ dataDir: h, env, engine: fakeEngine(join(h, 'engine', 'home')).engine })
    cleanup.push(() => home.stop())
    const r2 = await fetch(`http://127.0.0.1:${home.ports.bridge}/api/rpc/inbox`, { method: 'POST', headers, body: '{"args":[]}' })
    expect(r2.status).toBe(401)
  })

  it("paired with a Mac: every own bot is pointed at the VPS's app MCP, which gives it the tools that the Mac's bots have: questions, messages, apps", async () => {
    const d = data()
    const home = join(d, 'engine', 'home')
    for (const p of ['seo', 'share-0123456789abcdef']) fs.mkdirSync(join(home, 'profiles', p), { recursive: true })
    writeHubPair(d, fileSecretBox(join(d, 'secret.key')), { macId: 'mac-1', ...newPairSecrets() })
    writeHomeState(join(d, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: machineId(d), since: 0, peers: [] })
    const { engine } = fakeEngine(home)
    const calls: string[][] = []
    engine.cli = async (args) => (calls.push(args), { code: args.includes('get') ? 1 : 0, stdout: '', stderr: '' })
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    const key = `mcp_servers.${APP_NAMES.appMcp}.url`
    const urlSet = (p: string) => calls.find((c) => c.includes(key) && c.includes('set') && (p === 'default' ? c[0] !== '-p' : c[1] === p))?.at(-1)
    await vi.waitFor(() => expect(urlSet('seo')).toBeDefined(), { timeout: 4000 })
    const { secret } = loadMcpConfig(d)
    const base = `http://127.0.0.1:${srv.ports.mcp}/mcp/${secret}`
    expect(urlSet('seo')).toBe(`${base}/seo`)
    expect(urlSet('default')).toBe(`${base}/default`)
    // A share is never registered.
    expect(calls.some((c) => c.includes('share-0123456789abcdef'))).toBe(false)
    const client = new Client({ name: 't', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(urlSet('seo')!)))
    cleanup.push(() => client.close())
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(['ask_owner', 'get_owner_answer', 'list_apps', 'message_owner', 'publish_app', 'record_owner_answer', 'unpublish_app']))
    // The question is a card of this machine, which the Mac's list and the phone show too; the answer comes back to the bot.
    const asked = await client.callTool({ name: 'ask_owner', arguments: { question: 'Which one shall I send?', why: 'Two offers are ready.', options: [{ label: 'First' }, { label: 'Second' }] } })
    expect(JSON.stringify(asked)).toContain('waiting')
    const items = JSON.parse(fs.readFileSync(join(d, 'asks.json'), 'utf8')) as unknown
    expect(JSON.stringify(items)).toContain('Which one shall I send?')
  })

  it('not paired: no bot is registered', async () => {
    const d = data()
    const { engine } = fakeEngine(join(d, 'engine', 'home'))
    const calls: string[][] = []
    engine.cli = async (args) => (calls.push(args), { code: 0, stdout: '', stderr: '' })
    const srv = await startServer({ dataDir: d, env: { ...PORTS }, engine })
    cleanup.push(() => srv.stop())
    await new Promise((r) => setTimeout(r, 200))
    expect(calls.some((c) => c.includes('config'))).toBe(false)
  })
})
