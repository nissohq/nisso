// @vitest-environment node
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Share } from '../../shared/sharing'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'
import { GUEST_PROTOCOL, parseInvite } from '../../shared/sharing-protocol'
import { isolateHome, tempUserData } from '../engine/fixtures'
import type { Engine } from '../engine/types'
import { FakeTailscaleCli } from '../mobile/fake-funnel'
import { createFunnel } from '../mobile/funnel'
import { createTailscale } from '../mobile/tailscale'
import type { SharingHost } from './host'
import { PublishedStore } from './published'
import { createSharingHost, publicWayIn, shareSources, type HostDeps } from './wiring'

vi.mock('./engine-ops', async (original) => ({ ...(await original<object>()), packKnowsSharing: () => true }))

let userData: string
let home: string
let host: SharingHost
let make: (o?: Partial<HostDeps>) => SharingHost
let port: number | null
let rows: Share[]
let fails: string[]
const profile = (name: string, files: Record<string, string>): void => {
  const dir = name === 'default' ? home : join(home, 'profiles', name)
  fs.mkdirSync(dir, { recursive: true })
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(join(dir, f), text)
}
const engine = { mode: 'builtin', status: () => 'running', cli: () => Promise.reject(new Error('asked')) } as unknown as Engine
const post = async (path: string, body: object, token?: string): Promise<any> =>
  (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Tailscale-User-Login': 'anna@x', ...(token ? { Authorization: `Bearer ${token}` } : {}) } })).json()

beforeEach(() => {
  isolateHome()
  userData = tempUserData()
  home = join(userData, 'engine/home')
  port = null
  rows = []
  fails = []
  vi.spyOn(console, 'error').mockImplementation((...a) => void fails.push(a.join(' ')))
  make = (o) => createSharingHost({
    publicWay: null,
    userData, engine, http: {} as never, memoryBackend: () => 'nisso', systemVersion: () => '27.0', port: 0, isPackaged: true,
    chat: Object.assign(new EventEmitter(), { avatar: async () => 'data:x', clientGone: () => undefined }) as never,
    inbox: { items: () => [], upsertExternal: () => true, resolve: () => undefined },
    tailscale: {
      status: async () => ({ installed: true, running: true, loginName: null, dnsName: null }),
      publish: async (p) => { port = p; return 'https://mac.tail.ts.net/' },
      takeBack: async () => 'gone',
      serves: async () => true
    },
    shares: {
      list: () => rows, get: (id: string) => rows.find((s) => s.id === id) ?? null, onChange: () => () => undefined, recover: async () => undefined, stop: async () => ({ stopped: true }),
      create: async (g: { id: string; name: string }, sourceProfile: string, rules: object, id: string) => {
        rows.push({ ...rules, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, promptRevision: 1, state: 'ready', reason: null } as Share)
        return rows[0]
      }
    } as never,
    ...o
  })
  host = make()
})
afterEach(async () => {
  await host.stop()
  vi.restoreAllMocks()
})

it.runIf(process.platform === 'darwin')('a guest comes in, from the invite to the bots', async () => {
  profile('kira', { 'profile.yaml': 'display_name: Kira\ndescription: Writes.\n' })
  await host.start()
  expect(fs.readdirSync(userData)).toEqual(['engine'])
  await host.sharingSetOn(true)
  const rules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 } as const
  const { invite } = await host.sharingInvite({ guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: { ...rules, mcp: [] } }] })
  const a = await post('/guest/join', { code: parseInvite(invite)!.code, device: 'Mac' })
  expect((await host.sharingGet()).requests).toMatchObject([{ number: a.number, bots: ['Kira'] }])
  const id = await host.sharingAnswer(a.request, true)
  const { token } = await post('/guest/claim', { request: a.request, secret: a.secret })
  const hello = await post('/guest/rpc/hello', { args: [GUEST_PROTOCOL] }, token)
  expect(hello.value).toMatchObject({ guestName: 'Anna', bots: [{ name: 'Kira', description: 'Writes.', avatar: 'data:x', state: 'ready', remaining: 5 }] })
  expect((await host.sharingGet()).guests).toMatchObject([{ id, shares: [{ botName: 'Kira' }] }])
  expect((await host.sharingLog(id!)).map((r) => r.kind)).toEqual(['join', 'start'])
  for (const f of fs.readdirSync(userData).filter((n) => n.startsWith('sharing'))) expect([f, fs.statSync(join(userData, f)).mode & 0o777]).toEqual([f, 0o600])
  await host.sharingSetOn(false)
  await expect(post('/guest/rpc/hello', { args: [1] }, token)).rejects.toThrow()
  expect(fails).toEqual([])
})

it.runIf(process.platform === 'darwin')('a folder that is lent may be chosen again for the same bot, not for another', async () => {
  await host.start()
  const path = fs.realpathSync(fs.mkdtempSync(join(fs.realpathSync(userData), '../lent-')))
  fs.mkdirSync(join(path, 'in'))
  rows.push({ id: 'a', guestId: 'g', sourceProfile: 'kira', folder: { path, write: true }, state: 'ready' } as Share)
  for (const p of [path, join(path, 'in')]) {
    expect(await host.sharingCheckFolder(p, 'a')).toBeNull()
    for (const other of [undefined, 'b']) expect(await host.sharingCheckFolder(p, other)).toContain('sharing.folderTaken')
  }
})

it.runIf(process.platform === 'darwin')('a folder with a repository somewhere below cannot be lent', async () => {
  await host.start()
  const top = fs.realpathSync(fs.mkdtempSync(join(fs.realpathSync(userData), '../holds-')))
  fs.mkdirSync(join(top, 'a', 'b', '.git'), { recursive: true })
  expect(await host.sharingCheckFolder(top)).toContain('sharing.folderRepo')
})

it('the bots that can be lent', async () => {
  const good = 'model:\n  default: x\n  provider: openrouter\n'
  profile('default', { 'config.yaml': good })
  profile('kira', { 'config.yaml': `${good}mcp_servers:\n  mail: {command: x}\n  memory: {command: x}\n  docs: {url: "https://x"}\n` })
  profile('mira', { 'config.yaml': 'model:\n  default: x\n  provider: copilot-acp\n' })
  profile('nora', { 'config.yaml': '{' })
  profile('share-0123456789abcdef', { 'config.yaml': good })
  const deps = { layout: { home }, engine: { mode: () => 'builtin' }, memoryBackend: () => 'hindsight', nissoCli: () => Promise.reject(new Error('asked')) } as never
  expect(await shareSources(deps)).toEqual([
    { profile: 'default', name: 'Nisso', mcp: [], memoryShareable: false, cannot: null },
    { profile: 'kira', name: 'kira', mcp: ['mail', 'docs'], memoryShareable: false, cannot: null },
    { profile: 'mira', name: 'mira', mcp: [], memoryShareable: false, cannot: 'sharing.modelRuntime' },
    { profile: 'nora', name: 'nora', mcp: [], memoryShareable: false, cannot: 'sharing.sourceConfig' }
  ])
  expect(await shareSources({ ...(deps as object), engine: { mode: () => 'external' } } as never)).toEqual([])
})

it.runIf(process.platform === 'darwin')('what a guest taught is there also when the bot got another name', async () => {
  profile('kira', { 'profile.yaml': '' })
  await host.start()
  await host.sharingSetOn(true)
  fs.writeFileSync(join(userData, 'sharing-guests.json'), JSON.stringify({
    version: 1, on: true, guests: [], invites: [], requests: [], kept: [],
    ended: [{ share: '0123456789abcdef', sourceProfile: 'kira', guestName: 'Anna', endedAt: 1 }]
  }))
  const path = join(home, 'profiles/kira/nisso_memory')
  fs.mkdirSync(path, { recursive: true })
  const db = new DatabaseSync(join(path, 'memory.db'))
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, content TEXT, created_at INTEGER, retracted_at INTEGER, author TEXT);
    CREATE TABLE daily_logs (id INTEGER PRIMARY KEY, agent_id TEXT, date TEXT, content TEXT, created_at INTEGER, author TEXT);
    CREATE TABLE daily_log_memory (daily_log_id INTEGER, memory_id INTEGER);
    INSERT INTO memories VALUES (1, 'kira', 'x', 1, NULL, 'share-0123456789abcdef')`)
  db.close()
  fs.renameSync(join(home, 'profiles/kira'), join(home, 'profiles/mira'))
  expect(await host.sharingMemories('0123456789abcdef')).toMatchObject([{ id: 'm1', text: 'x' }])
  expect(await host.sharingEnded()).toMatchObject([{ share: '0123456789abcdef', memories: 1 }])
})

it('the door from the internet is there unless it is switched off', () => {
  for (const packaged of [true, false]) expect(publicWayIn(packaged, { NISSO_PUBLIC_DOOR: '0' })).toBeNull()
  expect(publicWayIn(true, {})?.port).toBe(APP_PORTS.sharingPublic)
  expect(publicWayIn(false, {})?.port).toBe(DEV_PORTS.sharingPublic)
})

it.runIf(process.platform === 'darwin')("the guests' door leaves the port that the phone's has stored", async () => {
  profile('kira', { 'profile.yaml': '' })
  new PublishedStore(userData, 'mobile-public-door.json').save([{ dnsName: 'mac.tail.ts.net', loginName: 'g@x', port: 1, funnelPort: 443, down: true }])
  const cli = new FakeTailscaleCli()
  host = make({ publicWay: { port: 0, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status, reach: async () => true } })
  await host.start()
  await host.sharingSetOn(true)
  const rules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 } as const
  await host.sharingInvitePublic({ guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: { ...rules, mcp: [] } }] })
  expect(Object.keys(cli.funnel)).toEqual(['mac.tail.ts.net:8443'])
})
