// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { HOMEBASE_ITEM_KEY } from '../../core/homebase/items'
import { createHub } from '../../core/sync/hub'
import { openHubStore } from '../../core/sync/hub-store'
import { machineId } from '../../core/homebase/machine-id'
import { writeHomeState } from '../../core/homebase/state'
import type { SecretBox } from '../../core/host'
import { openDocStore } from '../../core/sync/doc-store'
import { sha256 } from '../../core/sync/docs'
import { newPairSecrets, writeClientPair, writeHubPair } from '../../core/sync/pair'
import type { Engine } from '../engine/types'
import type { EngineHttp } from '../engine-api/http'
import type { Importer } from '../importer/wiring'
import { ProjectStore } from '../projects/store'
import { StateFile } from '../state-file'
import { macOnline, macSync } from './wiring'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'mac-sync-'))
  dirs.push(d)
  return d
}

it('holds up the files and the memories while an import runs, says so, and tells the import which bots were renamed or deleted', async () => {
  const userData = tmp()
  const home = tmp()
  for (const b of ['kuto', 'regi']) {
    fs.mkdirSync(join(home, 'profiles', b), { recursive: true })
    fs.writeFileSync(join(home, 'profiles', b, 'SOUL.md'), b)
  }
  const box: SecretBox = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() } as SecretBox
  const self = machineId(userData)
  const VPS = 'vps-1'
  writeClientPair(userData, box, { token: 't', key: randomBytes(32).toString('base64'), hubUrl: 'https://vps.example', hubId: VPS })
  writeHomeState(join(userData, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: self, since: 0, peers: [{ id: VPS, kind: 'vps', name: 'VPS', transport: 'https', url: 'https://vps.example' }] })

  const asked: string[] = []
  const store = openDocStore(tmp())
  const answer = (path: string, since: number, body: Parameters<typeof store.push>[2]): Record<string, unknown> => {
    if (path === '/api/sync/hello') return { version: null, skew: null, hub: VPS }
    if (path === '/api/sync/active') return { active: { machine: self, epoch: 1 } }
    if (path === '/api/sync/changes') return { ...store.changes(since) }
    if (path === '/api/sync/mcp') return { places: [] }
    if (path === '/api/sync/push') return { result: store.push(self, Date.now(), body) }
    return { changes: [], seq: 0, backend: null, files: [], items: [] }
  }
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url))
    asked.push(pathname)
    return new Response(JSON.stringify({ time: Date.now(), ...answer(pathname, Number(searchParams.get('since')), init?.body ? JSON.parse(String(init.body)).files : []) }), { status: 200 })
  }) as typeof globalThis.fetch

  const engine = {
    home: () => home,
    cli: async (args: string[]) => {
      if (args[1] === 'rename') fs.renameSync(join(home, 'profiles', args[2]), join(home, 'profiles', args[3]))
      return { code: 0 }
    }
  } as unknown as Engine
  const http = { get: async () => ({ platforms: [] }), send: async () => ({}) } as unknown as EngineHttp
  const projects = new ProjectStore(new StateFile(join(userData, 'nisso-projects.json')))
  const project = projects.create({ name: 'Webshop' }, null)
  let isImporting = true
  const map = { rename: vi.fn(), remove: vi.fn() }
  const prefs = { botRenamed: vi.fn(), botDeleted: vi.fn() }
  const run = { betweenRuns: async (fn: () => Promise<unknown>) => (isImporting ? null : fn()) }
  let answers: boolean | null = true
  const questions = { get: () => answers, set: (on: boolean) => void (answers = on) }
  const m = macSync({ prefs, questions, kanban: { get: () => null, set: () => undefined }, userData, box, http, engine, fetch, certNotAfter: async () => null, inbox: { items: () => [], upsertExternal: () => true, resolve: () => undefined }, projects, importer: { run, map } as unknown as Pick<Importer, 'run' | 'map'> })!

  await m.poke()
  expect(asked).toContain('/api/sync/hello')
  expect(asked.filter((p) => /changes|push|mem/.test(p))).toEqual([])
  expect(m.status()).toMatchObject({ configSync: false, importing: true })

  isImporting = false
  await m.poke()
  expect(asked).toContain('/api/sync/push')
  expect(asked.some((p) => p.startsWith('/api/sync/mem/'))).toBe(true)
  expect(m.status()).toMatchObject({ configSync: true, importing: false })

  expect(store.doc(`bot/default/projects/${project.id}.json`)?.content.toString()).toContain('Webshop')
  const switched = 'bot/default/projects/questions.json'
  expect(store.doc(switched)?.content.toString()).toBe('{"enabled":true}')
  store.push(VPS, Date.now(), [{ path: switched, baseRev: 1, sha256: sha256('{"enabled":false}'), content: Buffer.from('{"enabled":false}').toString('base64') }])
  store.push(VPS, Date.now(), [], [{ kind: 'rename', profile: 'kuto', to: 'kutato' }, { kind: 'delbot', profile: 'regi' }])
  await m.poke()
  store.close()
  expect(answers).toBe(false)
  expect(fs.readdirSync(join(home, 'profiles')).filter((n) => !n.startsWith('.'))).toEqual(['kutato'])
  expect(map.rename.mock.calls).toEqual([['kuto', 'kutato']])
  expect(map.remove.mock.calls).toEqual([['regi']])
  expect(prefs.botRenamed.mock.calls).toEqual([['kuto', 'kutato']])
  expect(prefs.botDeleted.mock.calls).toEqual([['regi']])
})

it("runs this Mac's gateway whatever is selected: no start gate, no platform switched off, nothing moved by a switch", async () => {
  const userData = tmp()
  const home = tmp()
  fs.mkdirSync(join(home, 'profiles', 'finder'), { recursive: true })
  const config = 'platforms:\n  telegram:\n    enabled: true\n'
  fs.writeFileSync(join(home, 'profiles', 'finder', 'config.yaml'), config)
  fs.mkdirSync(join(home, 'profiles', 'finder', 'platforms', 'pairing'), { recursive: true })
  fs.writeFileSync(join(home, 'profiles', 'finder', 'platforms', 'pairing', 'telegram-approved.json'), '{"42":{}}')
  const box: SecretBox = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() } as SecretBox
  const self = machineId(userData)
  const VPS = 'vps-1'
  writeClientPair(userData, box, { token: 't', key: randomBytes(32).toString('base64'), hubUrl: 'https://vps.example', hubId: VPS })
  writeHomeState(join(userData, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: self, since: 0, peers: [{ id: VPS, kind: 'vps', name: 'VPS', transport: 'https', url: 'https://vps.example' }] })
  // An older Nisso's cache: the VPS owned this bot's Telegram.
  fs.mkdirSync(join(userData, 'sync'), { recursive: true })
  fs.writeFileSync(join(userData, 'sync', 'gateway-owners.json'), JSON.stringify({ owners: [{ profile: 'finder', platform: 'telegram', owner: VPS, epoch: 2, pendingTo: null }], forced: [], at: 1, active: VPS, activeEpoch: 1 }))

  const asked: string[] = []
  let active = { machine: VPS, epoch: 1 }
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url))
    asked.push(`${init?.method ?? 'GET'} ${pathname}`)
    let body: Record<string, unknown> = { changes: [], seq: 0, places: [], entries: [], backends: {} }
    if (pathname === '/api/sync/hello') body = { version: null, skew: null, hub: VPS }
    if (pathname === '/api/sync/active' && init?.method === 'POST') {
      const to = JSON.parse(String(init.body)).to === 'hub' ? VPS : self
      active = { machine: to, epoch: active.epoch + 1 }
      body = { epoch: active.epoch }
    } else if (pathname === '/api/sync/active') body = { active }
    return new Response(JSON.stringify({ time: Date.now(), ...body }), { status: 200 })
  }) as typeof globalThis.fetch
  const engine = { home: () => home, cli: async () => ({ code: 0 }) } as unknown as Engine
  const sent: string[] = []
  const http = { get: async () => ({ platforms: [{ id: 'telegram', configured: true, enabled: true }] }), send: async (_m: string, path: string) => (sent.push(path), {}) } as unknown as EngineHttp
  const projects = new ProjectStore(new StateFile(join(userData, 'nisso-projects.json')))
  const m = macSync({ prefs: { botRenamed: vi.fn(), botDeleted: vi.fn() }, questions: { get: () => null, set: () => undefined }, kanban: { get: () => null, set: () => undefined }, userData, box, http, engine, fetch, certNotAfter: async () => null, inbox: { items: () => [], upsertExternal: () => true, resolve: () => undefined }, projects, importer: null })!

  expect('gate' in m).toBe(false)
  await m.poke()
  expect(m.status().active).toBe('vps')
  expect(await m.switchTo('mac')).toBe('moved')
  expect(m.status().active).toBe('mac')
  expect(await m.switchTo('vps')).toBe('moved')
  expect(m.status().active).toBe('vps')
  expect(asked.filter((p) => p.includes('/gateway'))).toEqual([])
  expect(sent.filter((p) => p.includes('/messaging/'))).toEqual([])
  // Nothing is paused, resumed or moved by a switch: it only picks what is shown.
  expect(sent.filter((p) => p.includes('/cron/'))).toEqual([])
  expect(fs.readFileSync(join(home, 'profiles', 'finder', 'config.yaml'), 'utf8')).toBe(config)
  expect(fs.readFileSync(join(home, 'profiles', 'finder', 'platforms', 'pairing', 'telegram-approved.json'), 'utf8')).toBe('{"42":{}}')
  m.stop()
})

it('the Mac counts as online on its own clock, not the passes: a sleep and the network going down reset it, a long pass does not', () => {
  vi.useFakeTimers()
  try {
    let now = 1_000_000
    let up = true
    const handlers: Record<string, () => void> = {}
    const power = { on: (ev: 'suspend' | 'resume', cb: () => void) => void (handlers[ev] = cb), off: (ev: 'suspend' | 'resume') => void delete handlers[ev] }
    const w = macOnline({ isOnline: () => up, power, now: () => now, everyMs: 5_000 })
    expect(w.since()).toBe(1_000_000)
    now += 300_000
    vi.advanceTimersByTime(300_000)
    expect(w.since()).toBe(1_000_000)
    up = false
    vi.advanceTimersByTime(5_000)
    expect(w.since()).toBeNull()
    up = true
    now += 5_000
    vi.advanceTimersByTime(5_000)
    expect(w.since()).toBe(now)
    handlers.suspend()
    expect(w.since()).toBeNull()
    now += 3_600_000
    handlers.resume()
    expect(w.since()).toBe(now)
    w.stop()
    expect(Object.keys(handlers)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('a new Mac and a VPS not updated yet (sync protocol 2): nothing syncs, no job gets a home, the owner is told to update both; a switch on either side moves no job', async () => {
  const userData = tmp()
  const home = tmp()
  const hubDir = tmp()
  const cronDir = join(home, 'profiles', 'default', 'cron')
  fs.mkdirSync(cronDir, { recursive: true })
  const jobs = [{ id: 'm1', name: 'Morning', prompt: 'Sum it up', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, deliver: 'local', repeat: { times: null, completed: 0 }, enabled: true, state: 'scheduled', last_run_at: null }]
  fs.writeFileSync(join(cronDir, 'jobs.json'), JSON.stringify({ jobs }))
  const box: SecretBox = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() } as SecretBox
  const self = machineId(userData)
  const VPS = 'vps-1'
  const secrets = newPairSecrets()
  writeHubPair(hubDir, box, { macId: self, ...secrets })
  const store = openHubStore(hubDir)
  const docs = openDocStore(hubDir)
  store.setActive(self)
  // The VPS as released before job homes: its hub speaks sync protocol 2.
  const hub = createHub({ dataDir: hubDir, self: VPS, store, docs, peer: () => self, version: () => ({ protocol: 2, app: '0.1.3', core: 'none' }), log: () => undefined })
  const server = http.createServer((req, res) => void hub.handle(req, res, (req.url ?? '').split('?')[0]))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  writeClientPair(userData, box, { ...secrets, hubUrl: url, hubId: VPS })
  writeHomeState(join(userData, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: self, since: 0, peers: [{ id: VPS, kind: 'vps', name: 'VPS', transport: 'tailnet', url }] })
  const engine = { home: () => home, cli: async () => ({ code: 0 }) } as unknown as Engine
  const sent: string[] = []
  const engineHttp = { get: async () => ({}), send: async (m: string, path: string) => (sent.push(`${m} ${path}`), {}) } as unknown as EngineHttp
  const raised: string[] = []
  const inbox = { items: () => [], upsertExternal: (i: { key: string }) => (raised.push(i.key), true), resolve: () => undefined }
  const projects = new ProjectStore(new StateFile(join(userData, 'nisso-projects.json')))
  const m = macSync({ prefs: { botRenamed: vi.fn(), botDeleted: vi.fn() }, questions: { get: () => null, set: () => undefined }, kanban: { get: () => null, set: () => undefined }, userData, box, http: engineHttp, engine, certNotAfter: async () => null, inbox, projects, importer: null })!
  try {
    await m.poke()
    expect(m.status().skew).toBe('protocol')
    expect(raised).toContain(HOMEBASE_ITEM_KEY.syncSkew)
    // No doc reached the old hub: the old VPS cannot take a job with a home for one it does not know.
    expect(docs.changes(0).changes).toEqual([])
    // The owner switches on the VPS (its web screens, the phone), and on the Mac: no job is paused, resumed or moved here.
    store.setActive(VPS)
    await m.poke()
    await m.switchTo('vps')
    await m.poke()
    expect(store.active()).toEqual({ machine: VPS, epoch: 2 })
    expect(docs.changes(0).changes).toEqual([])
    expect(sent.filter((p) => p.includes('/cron/'))).toEqual([])
    expect((JSON.parse(fs.readFileSync(join(cronDir, 'jobs.json'), 'utf8')) as { jobs: { enabled: boolean }[] }).jobs.map((j) => j.enabled)).toEqual([true])
  } finally {
    m.stop()
    await new Promise((r) => server.close(r))
    store.close()
    docs.close()
  }
})

it('the Mac updated first: against a VPS on the old protocol it follows the old rule (the VPS was selected: its own jobs paused here), sends nothing, and keeps it while the VPS is away', async () => {
  const userData = tmp()
  const home = tmp()
  fs.mkdirSync(join(home, 'profiles'), { recursive: true })
  fs.mkdirSync(join(home, 'cron'), { recursive: true })
  fs.writeFileSync(join(home, 'cron', 'jobs.json'), JSON.stringify({ jobs: [{ id: 'm1', name: 'Morning', prompt: 'x', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, enabled: true, state: 'scheduled' }] }))
  const box: SecretBox = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() } as SecretBox
  const self = machineId(userData)
  const VPS = 'vps-1'
  writeClientPair(userData, box, { token: 't', key: randomBytes(32).toString('base64'), hubUrl: 'https://vps.example', hubId: VPS })
  writeHomeState(join(userData, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: self, since: 0, peers: [{ id: VPS, kind: 'vps', name: 'VPS', transport: 'https', url: 'https://vps.example' }] })
  // At the last contact before the update the VPS was selected (0.1.3: it ran every job).
  fs.mkdirSync(join(userData, 'sync'), { recursive: true })
  fs.writeFileSync(join(userData, 'sync', 'gateway-owners.json'), JSON.stringify({ at: 1, active: VPS, activeEpoch: 3 }))
  // The job is from before the update: the hub has it, so the old VPS runs it.
  fs.writeFileSync(join(userData, 'sync', 'config-state.json'), JSON.stringify({ docs: { 'bot/default/cron/m1.json': { rev: 1, sha256: 'x' } } }))
  const asked: string[] = []
  let down = false
  const fetch = (async (url: string | URL | Request) => {
    const { pathname } = new URL(String(url))
    if (down) throw new TypeError('fetch failed')
    asked.push(pathname)
    if (pathname === '/api/sync/hello') return new Response(JSON.stringify({ time: Date.now(), version: { protocol: 2, app: '0.1.3', core: 'c' }, skew: 'protocol', hub: VPS }), { status: 200 })
    return new Response(JSON.stringify({ error: 'skew', skew: 'protocol' }), { status: 409 })
  }) as typeof globalThis.fetch
  const engine = { home: () => home, cli: async () => ({ code: 0 }) } as unknown as Engine
  const sent: string[] = []
  const http = { get: async () => ({}), send: async (m: string, path: string) => (sent.push(`${m} ${path}`), {}) } as unknown as EngineHttp
  const projects = new ProjectStore(new StateFile(join(userData, 'nisso-projects.json')))
  const m = macSync({ prefs: { botRenamed: vi.fn(), botDeleted: vi.fn() }, questions: { get: () => null, set: () => undefined }, kanban: { get: () => null, set: () => undefined }, userData, box, http, engine, fetch, certNotAfter: async () => null, inbox: { items: () => [], upsertExternal: () => true, resolve: () => undefined }, projects, importer: null })!
  await m.poke()
  expect(m.status()).toMatchObject({ skew: 'protocol' })
  expect(sent).toEqual(['POST /api/cron/jobs/m1/pause'])
  expect(asked.filter((p) => p !== '/api/sync/hello')).toEqual([])
  const st = JSON.parse(fs.readFileSync(join(userData, 'sync', 'cron-state.json'), 'utf8'))
  expect(st.homes).toEqual({})
  // The VPS cannot be reached for a while: still the old rule (the job stays paused here, gets no home).
  down = true
  fs.writeFileSync(join(home, 'cron', 'jobs.json'), JSON.stringify({ jobs: [{ id: 'm1', name: 'Morning', prompt: 'x', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, enabled: false, state: 'paused' }] }))
  await m.poke()
  expect(JSON.parse(fs.readFileSync(join(userData, 'sync', 'cron-state.json'), 'utf8')).homes).toEqual({})
  expect(sent.filter((s) => s.includes('resume'))).toEqual([])
})
