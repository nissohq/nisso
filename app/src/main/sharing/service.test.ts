// @vitest-environment node
import { LocalizedError } from '../../shared/i18n/errors'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import type { Share, ShareRules } from '../../shared/sharing'
import { freezeStateFiles } from '../state-file'
import type { RenderedShare, ShareSource } from './profile-files'
import { ShareService, type ShareHost } from './service'
import { ShareStore } from './store'

const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50 }
const GUEST = { id: 'g1', name: 'Anna' }
const DB = 'ab'.repeat(16)
const SOURCE: ShareSource = {
  configYaml: 'model: {default: claude-x, provider: anthropic}\nmcp_servers: {notes: {command: notes}}\n',
  env: {}, home: '/e/home', agentId: 'default', soul: 'Kira', modelKeyNames: [], memoryDbId: DB
}
const ID = '0123456789abcdef'
const share = (o: Partial<Share> = {}): Share => ({
  ...RULES, id: ID, guestId: 'g1', guestName: 'Anna', sourceProfile: 'default', profile: `share-${o.id ?? ID}`, revision: 1, promptRevision: 1,
  state: 'ready', reason: null, ...o
})
/** How a share is taken down. */
const DOWN = ['interruptTurns', 'lock', 'stopProcesses', 'stopProcesses']
const code = (s: Share): string | null => (s.reason ? (decodeError(s.reason)?.code ?? s.reason) : null)

let dir: string
let folder: string
let store: ShareStore
/** The engine as the service sees it: what was called, and what each call answers. */
let calls: string[]
let written: RenderedShare[]
let stateAt: Record<string, string | undefined>
let does: Record<string, (arg: string) => unknown>
let host: ShareHost
/** The shares that the endpoint of the guest's own tools was asked for, and whether for a new secret. */
let toolsAsked: [string, boolean][]
/** The endpoint's secret of each share: made anew when asked so, or when it has none. */
let secretOf: Record<string, string>
/** The pid of the engine's server; null when it does not run. */
let serve: number | null

const setup = () => {
  calls = []
  written = []
  stateAt = {}
  does = {}
  serve = 1
  toolsAsked = []
  secretOf = {}
  const answer = async <T>(name: string, arg: string, usual: T): Promise<T> => {
    calls.push(name)
    stateAt[name] = store.list()[0]?.state
    return (name in does ? await does[name](arg) : usual) as T
  }
  host = {
    ops: {
      createProfile: (n) => answer('createProfile', n, undefined),
      deleteProfile: (n) => answer('deleteProfile', n, undefined),
      writeFiles: async (n, files) => {
        await answer('writeFiles', n, undefined)
        written.push(files)
      },
      configIntact: (n) => answer('configIntact', n, true),
      forgetKeys: (n) => answer('forgetKeys', n, undefined),
      lock: (n) => answer('lock', n, undefined),
      selfTest: () => answer('selfTest', '', { ok: true, failed: [] }),
      loaded: (n) => answer('loaded', n, true),
      offeredToolsets: (n) => answer('offeredToolsets', n, ['clarify', 'skills', 'memory']),
      stopProcesses: (id) => answer('stopProcesses', id, true),
      interruptTurns: (n) => answer('interruptTurns', n, undefined)
    },
    source: async () => SOURCE,
    mode: () => 'builtin',
    servePid: () => serve,
    macos: () => 14,
    memoryBackend: () => 'nisso',
    packKnowsSharing: () => true, packKnowsHindsightShares: () => false,
    profileHome: (n) => `/e/home/profiles/${n}`,
    shareProfiles: () => [],
    checkFolder: (p) => p,
    holdsRepo: async () => undefined,
    guestTools: (id, o) => {
      toolsAsked.push([id, o.fresh])
      if (o.fresh || !secretOf[id]) secretOf[id] = `secret-${toolsAsked.length}`.padEnd(40, 'x')
      return { url: `http://127.0.0.1:4000/guest-tools/${id}`, secret: secretOf[id] }
    }
  }
  return new ShareService(store, host)
}
const reload = () => new ShareStore(dir).list()

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'sharing-service-')))
  folder = join(dir, 'folder')
  store = new ShareStore(dir)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('create', () => {
  it('is on record before the engine is touched, and runs only once everything was checked', async () => {
    const s = await setup().create(GUEST, 'kira', RULES)
    expect(calls).toEqual(['createProfile', 'configIntact', 'writeFiles', 'loaded', 'offeredToolsets', 'configIntact'])
    expect(stateAt).toEqual({ createProfile: 'preparing', configIntact: 'preparing', writeFiles: 'preparing', loaded: 'preparing', offeredToolsets: 'preparing' })
    expect(s).toEqual({ ...RULES, id: expect.stringMatching(/^[0-9a-f]{16}$/), guestId: 'g1', guestName: 'Anna', sourceProfile: 'kira', profile: `share-${s.id}`, revision: 1, promptRevision: 1, state: 'ready', reason: null })
    expect(reload()).toEqual([s])
    expect(JSON.parse(written[0].shareJson)).toMatchObject({ shareId: s.id, guestName: 'Anna' })
  })
  it('that fails leaves nothing behind', async () => {
    const s = setup()
    does.createProfile = () => { throw new Error('no') }
    await expect(s.create(GUEST, 'kira', RULES)).rejects.toThrow('no')
    expect(calls).toEqual(['createProfile', 'deleteProfile'])
    expect(reload()).toEqual([])
  })
  it('that fails and cannot be cleared away is cleared away at the next start', async () => {
    const s = setup()
    does.createProfile = does.deleteProfile = () => { throw new Error('no') }
    await expect(s.create(GUEST, 'kira', RULES)).rejects.toThrow('no')
    expect(reload()).toMatchObject([{ state: 'preparing' }])
  })
  it('refuses a folder that may not be shared, before anything is made', async () => {
    const s = setup()
    host.checkFolder = () => { throw new Error('protected') }
    await expect(s.create(GUEST, 'kira', { ...RULES, folder: { path: '/', write: true } })).rejects.toThrow('protected')
    expect(calls).toEqual([])
    expect(store.exists()).toBe(false)
  })
  it('refuses a folder with a repository below it, before anything is made', async () => {
    const s = setup()
    host.holdsRepo = async () => { throw new LocalizedError('sharing.folderRepo') }
    await expect(s.create(GUEST, 'kira', { ...RULES, folder: { path: '/f', write: true } })).rejects.toThrow('sharing.folderRepo')
    expect(calls).toEqual([])
    expect(store.exists()).toBe(false)
  })
  it('looks below a folder only once it may be shared, and then below its real path', async () => {
    const s = setup()
    const walked: string[] = []
    host.holdsRepo = async (p) => void walked.push(p)
    host.checkFolder = () => { throw new LocalizedError('sharing.folderProtected') }
    await expect(s.create(GUEST, 'kira', { ...RULES, folder: { path: '/', write: true } })).rejects.toThrow('sharing.folderProtected')
    expect(walked).toEqual([])
    host.checkFolder = () => '/real'
    await s.create(GUEST, 'kira', { ...RULES, folder: { path: '/link', write: true } })
    expect(walked[0]).toBe('/real')
    expect(walked.every((p) => p === '/real')).toBe(true)
  })
  it('checks the folder against those of the other shares, and keeps its real path', async () => {
    store.put(share({ id: 'f'.repeat(16), folder: { path: '/other', write: false } }))
    const s = setup()
    const seen: string[][] = []
    host.checkFolder = (_p, others) => { seen.push(others); return '/real' }
    does.offeredToolsets = () => ['file']
    expect(await s.create(GUEST, 'kira', { ...RULES, folder: { path: '/link', write: true } })).toMatchObject({ state: 'ready', folder: { path: '/real', write: true } })
    // before looking below it, again after (the wait), and when it is checked to run
    expect(seen).toEqual([['/other'], ['/other'], ['/other']])
  })
  it('with another engine leaves nothing on record', async () => {
    const s = setup()
    host.mode = () => 'external'
    await expect(s.create(GUEST, 'kira', RULES)).rejects.toThrow('sharing.builtinOnly')
    expect(calls).toEqual([])
    expect(store.exists()).toBe(false)
  })
  it('never shares a share', async () => {
    await expect(setup().create(GUEST, `share-${ID}`, RULES)).rejects.toThrow('sharing.sourceGone')
    expect(store.exists()).toBe(false)
  })
})

describe('start', () => {
  const start = async (o: Partial<Share> = {}) => {
    const s = setup()
    store.put(share({ state: 'stopped', ...o }))
    return s
  }
  it.each<[string, string, () => void, Partial<Share>]>([
    ['an old macOS', 'macosOld', () => { host.macos = () => 13 }, {}],
    ['a macOS that cannot be told', 'macosOld', () => { host.macos = () => null }, {}],
    ['another engine', 'builtinOnly', () => { host.mode = () => 'external' }, {}],
    ['an engine that knows no sharing', 'engineOld', () => { host.packKnowsSharing = () => false }, {}],
    ['a source bot that is gone', 'sourceGone', () => { host.source = async () => null }, {}],
    ['a source memory that is not there yet', 'memoryNotReady', () => { host.source = async () => ({ ...SOURCE, memoryDbId: null }) }, { memory: 'read' }],
    ['another memory backend', 'memoryBackend', () => { host.memoryBackend = () => 'hindsight' }, { memory: 'shared' }],
    ['no memory, with an engine that could bind Hindsight', 'memoryBackend', () => { host.memoryBackend = () => 'none'; host.packKnowsHindsightShares = () => true }, { memory: 'shared' }],
    ['Hindsight memory with an engine that cannot share it', 'memoryBackend', () => { host.memoryBackend = () => 'hindsight'; host.packKnowsHindsightShares = () => false }, { memory: 'read' }],
    ['a failing jail', 'jailBroken', () => { does.selfTest = () => ({ ok: false, failed: ['loopback'] }) }, { folder: { path: '/f', write: false } }],
    ['an engine that does not run', 'notChecked', () => { serve = null }, {}],
    ['an engine that was started again meanwhile', 'notChecked', () => { does.offeredToolsets = () => { serve = 2; return [] } }, {}],
    ['an engine that went down meanwhile', 'notChecked', () => { does.loaded = () => { serve = null; return true } }, {}],
    ['a jail test that throws', 'checkFailed', () => { does.selfTest = () => { throw new Error('no JSON') } }, { folder: { path: '/f', write: false } }],
    ['a hook that is not loaded', 'notGuarded', () => { does.loaded = () => false }, {}],
    ['one toolset too many', 'extraTools', () => { does.offeredToolsets = () => ['clarify', 'browser'] }, {}],
    ['a failing write', 'checkFailed', () => { does.writeFiles = () => { throw new Error('disk full') } }, {}],
    ['an engine that does not answer', 'checkFailed', () => { does.loaded = () => { throw new Error('ECONNREFUSED') } }, {}],
    ['a folder that may no longer be shared', 'checkFailed', () => { host.checkFolder = () => { throw new Error('x') } }, { folder: { path: '/f', write: false } }],
    ['a folder that is in a repository now', 'folderRepo', () => { host.checkFolder = () => { throw new LocalizedError('sharing.folderRepo') } }, { folder: { path: '/f', write: false } }],
    ['a folder that now holds a repository', 'folderRepo', () => { host.holdsRepo = async () => { throw new LocalizedError('sharing.folderRepo') } }, { folder: { path: '/f', write: false } }],
    ['a folder that now leads elsewhere', 'folderMissing', () => { host.checkFolder = () => '/elsewhere' }, { folder: { path: '/f', write: false } }]
  ])('does not run with %s', async (_what, reason, breakIt, o) => {
    const s = await start(o)
    breakIt()
    const r = await s.start(ID)
    expect([r.state, code(r)]).toEqual(['stopped', `sharing.${reason}`])
    expect(reload()).toEqual([r])
    expect(calls.slice(-4)).toEqual(['interruptTurns', 'lock', 'stopProcesses', 'stopProcesses'])
  })
  it.each<[string, Partial<Share>]>([['its own memory', { memory: 'own' }]])('runs on another memory backend with %s', async (_w, o) => {
    const s = await start(o)
    host.memoryBackend = () => 'none'
    expect(await s.start(ID)).toMatchObject({ state: 'ready', reason: null })
  })
  it.each(['shared', 'read'] as const)("runs %s on Hindsight memory with an engine that can bind it to the source's bank", async (memory) => {
    const s = await start({ memory })
    host.memoryBackend = () => 'hindsight'
    host.packKnowsHindsightShares = () => true
    expect(await s.start(ID)).toMatchObject({ state: 'ready', reason: null })
  })
  it('tests the jail only for a folder, after the files are there', async () => {
    const s = await start({ folder: { path: '/f', write: true }, terminal: true, webSearch: true, mcp: ['notes'] })
    does.offeredToolsets = () => ['clarify', 'skills', 'memory', 'file', 'terminal', 'search', 'notes']
    expect(await s.start(ID)).toMatchObject({ state: 'ready' })
    expect(calls).toEqual(['configIntact', 'writeFiles', 'stopProcesses', 'selfTest', 'loaded', 'offeredToolsets', 'configIntact'])
  })
  it('does not run next to what is left of an earlier time', async () => {
    const s = await start()
    does.stopProcesses = () => false
    expect(code(await s.start(ID))).toBe('sharing.stopFailed')
  })
  it.each([1, 2])('does not run with a config that somebody else has changed (look %i)', async (look) => {
    const s = await start()
    let looks = 0
    does.configIntact = () => ++looks !== look
    expect(code(await s.start(ID))).toBe('sharing.checkFailed')
    expect(calls.includes('writeFiles')).toBe(look === 2)
    // It is tried again.
    await s.checkPending()
    expect(reload()).toMatchObject([{ state: 'ready' }])
  })
  it('of a share that runs interrupts it first', async () => {
    const s = await start()
    await s.start(ID)
    calls = []
    expect(await s.start(ID)).toMatchObject({ state: 'ready' })
    expect(calls.slice(0, 5)).toEqual(['interruptTurns', 'configIntact', 'writeFiles', 'stopProcesses', 'stopProcesses'])
  })
  it('is not ready while it is being checked again', async () => {
    const s = await start({ state: 'ready' })
    await s.start(ID)
    expect(stateAt.writeFiles).toBe('stopped')
  })
  it('of none is an error', async () => {
    const s = await start({ state: 'ending' })
    for (const act of [() => s.start('f'.repeat(16)), () => s.stop('f'.repeat(16)), () => s.update('f'.repeat(16), RULES), () => s.end('f'.repeat(16), { deleteProfile: true })]) await expect(act()).rejects.toThrow('sharing.unknown')
    expect(calls).toEqual([])
  })
  it.each(['preparing', 'ending'] as const)('of a share that is %s says that, not that it ended', async (state) => {
    const s = await start({ state })
    await expect(s.start(ID)).rejects.toThrow('sharing.inProgress')
    await expect(s.update(ID, RULES)).rejects.toThrow('sharing.inProgress')
    expect(calls).toEqual([])
  })
  it.each(['preparing', 'ending'] as const)('of a share that is %s is finished by ending it', async (state) => {
    const s = await start({ state })
    expect(await s.end(ID, { deleteProfile: true })).toEqual({ stopped: true })
    expect(calls).toEqual(['interruptTurns', 'lock', 'stopProcesses', 'stopProcesses', 'deleteProfile'])
    expect(store.list()).toEqual([])
  })
  it('stays stopped even when locking it fails', async () => {
    const s = await start()
    does.loaded = () => false
    does.lock = does.stopProcesses = () => { throw new Error('x') }
    expect(await s.start(ID)).toMatchObject({ state: 'stopped' })
  })
})

describe('update', () => {
  const full: Partial<Share> = { folder: { path: '/f', write: true }, terminal: true, webSearch: true, mcp: ['notes'], memory: 'shared' }
  const rulesOf = (o: Partial<Share>): ShareRules => ({ ...RULES, ...(o as Partial<ShareRules>) })
  const ready = async (o: Partial<Share> = full) => {
    const s = setup()
    store.put(share(o))
    does.offeredToolsets = () => []
    if (o.state !== 'stopped') await s.start(ID)
    calls = []
    written = []
    return s
  }
  it.each<[string, Partial<ShareRules>]>([
    ['a tool', { terminal: false }],
    ['the web search', { webSearch: false }],
    ['an MCP server', { mcp: [] }],
    ['the folder', { folder: null }],
    ['the folder for another', { folder: { path: '/g', write: true } }],
    ['the right to write', { folder: { path: '/f', write: false } }],
    ['the shared memory', { memory: 'own' }],
    ['the right to write into the memory', { memory: 'read' }]
  ])('that takes away %s stops what is running', async (_what, less) => {
    const s = await ready()
    const r = await s.update(ID, rulesOf({ ...full, ...less }))
    expect(calls.slice(0, 5)).toEqual(['interruptTurns', 'configIntact', 'writeFiles', 'stopProcesses', 'stopProcesses'])
    expect(r).toMatchObject({ ...less, state: 'ready', revision: 2 })
    expect(reload()).toEqual([r])
  })
  it.each<[string, Partial<Share>]>([
    ['a tool', { webSearch: true }], ['an MCP server', { mcp: ['notes'] }], ['a folder', { folder: { path: '/f', write: true } }], ['messages', { dailyLimit: 99 }]
  ])('that only adds %s stops nothing', async (_what, more) => {
    const s = await ready({})
    expect(await s.update(ID, rulesOf(more))).toMatchObject({ ...more, state: 'ready', revision: 2 })
    expect(calls.filter((c) => !['configIntact', 'selfTest', 'loaded', 'offeredToolsets'].includes(c))).toEqual(['writeFiles'])
  })
  it("that takes away the guest's own tools interrupts the running turn first", async () => {
    const s = await ready({ ...full, guestMcp: true })
    const r = await s.update(ID, rulesOf({ ...full, guestMcp: false }))
    expect(calls.slice(0, 5)).toEqual(['interruptTurns', 'configIntact', 'writeFiles', 'stopProcesses', 'stopProcesses'])
    expect(r).toMatchObject({ guestMcp: false, state: 'ready', revision: 2 })
    expect(written.at(-1)!.config).not.toContain('nisso_guest')
  })
  it("that only allows the guest's own tools stops nothing", async () => {
    const s = await ready({})
    expect(await s.update(ID, rulesOf({ guestMcp: true }))).toMatchObject({ guestMcp: true, state: 'ready', revision: 2 })
    expect(calls.filter((c) => !['configIntact', 'selfTest', 'loaded', 'offeredToolsets'].includes(c))).toEqual(['writeFiles'])
    expect(written.at(-1)!.config).toContain('nisso_guest')
  })
  it("asks for a new secret of the guest's own tools at each start of the share, and keeps it over an update that stops nothing", async () => {
    const s = await ready({ guestMcp: true })
    const secrets = () => written.map((w) => /Bearer (\S+?)"/.exec(w.config)?.[1])
    await s.start(ID) // a restart: its processes go
    await s.update(ID, rulesOf({ guestMcp: true, webSearch: true })) // adds: a running engine keeps its secret
    await s.update(ID, rulesOf({ guestMcp: true })) // takes away: its processes go
    expect(toolsAsked).toEqual([[ID, true], [ID, true], [ID, false], [ID, true]])
    const [started, updated, lessened] = secrets()
    expect(updated).toBe(started)
    expect(lessened).toBe(secretOf[ID])
    expect(lessened).not.toBe(started)
  })
  it("of a share whose guest's tools are down leaves it stopped", async () => {
    const s = await ready({})
    host.guestTools = () => null
    expect(code(await s.update(ID, rulesOf({ guestMcp: true })))).toBe('sharing.guestToolsDown')
    host.guestTools = () => ({ url: 'http://127.0.0.1:4000/x', secret: 'y'.repeat(40) })
    await s.checkPending()
    expect(reload()).toMatchObject([{ state: 'ready', guestMcp: true }])
  })
  it('is on record as not ready, with the new rules, before any file is touched', async () => {
    const s = await ready()
    let seen: Share | undefined
    does.interruptTurns = () => { seen = reload()[0] }
    await s.update(ID, rulesOf({ ...full, terminal: false }))
    expect(seen).toMatchObject({ state: 'stopped', terminal: false, revision: 2 })
  })
  it.each(['writeFiles', 'interruptTurns', 'selfTest', 'loaded'])('whose %s fails leaves it stopped', async (what) => {
    const s = await ready()
    does[what] = () => { throw new Error('x') }
    expect(await s.update(ID, rulesOf({ ...full, terminal: false }))).toMatchObject({ state: 'stopped', revision: 2 })
    expect(reload()).toMatchObject([{ state: 'stopped' }])
    expect(calls).toContain('lock')
  })
  it('that cannot stop a process leaves it stopped', async () => {
    const s = await ready()
    does.stopProcesses = () => false
    expect(code(await s.update(ID, rulesOf({ ...full, terminal: false })))).toBe('sharing.stopFailed')
  })
  it('of a stopped share does not start it', async () => {
    const s = await ready({ state: 'stopped' })
    expect(await s.update(ID, rulesOf({ webSearch: true }))).toMatchObject({ state: 'stopped', webSearch: true, revision: 2 })
    expect(calls).toEqual([])
  })
  it('says when the prompt of old conversations no longer holds', async () => {
    const s = await ready({})
    const of = async (rules: Partial<ShareRules>, name?: string) => (await s.update(ID, rulesOf(rules), name)).promptRevision
    expect(await of({ webSearch: true })).toBe(1)
    expect(await of({ memory: 'read' })).toBe(2)
    expect(await of({ memory: 'read' }, 'Anna')).toBe(2)
    expect(await of({ memory: 'read' }, 'Paula')).toBe(3)
    expect(JSON.parse(written.at(-1)!.shareJson).guestName).toBe('Paula')
    expect(await of({ memory: 'own' })).toBe(4)
  })
  it('with a folder that may not be shared changes nothing', async () => {
    const s = await ready({})
    const walked: string[] = []
    host.holdsRepo = async (p) => void walked.push(p)
    host.checkFolder = () => { throw new Error('protected') }
    await expect(s.update(ID, rulesOf({ folder: { path: '/', write: false } }))).rejects.toThrow('protected')
    expect(reload()).toEqual([share()])
    expect(walked).toEqual([])
    host.checkFolder = () => '/real'
    await s.update(ID, rulesOf({ folder: { path: '/link', write: false } }))
    expect(walked[0]).toBe('/real')
    expect(walked.every((p) => p === '/real')).toBe(true)
  })
})

describe('stop', () => {
  it('locks the share, then ends what runs', async () => {
    const s = setup()
    store.put(share())
    expect(await s.stop(ID)).toEqual({ stopped: true })
    expect(calls).toEqual(DOWN)
    expect(stateAt.interruptTurns).toBe('stopped')
    expect(reload()).toMatchObject([{ state: 'stopped', reason: null }])
  })
  it.each<[string, (arg: string) => unknown]>([
    ['stopProcesses', () => false], ['stopProcesses', () => { throw new Error('x') }], ['lock', () => { throw new Error('x') }]
  ])('whose %s fails says so, and it stays stopped', async (what, how) => {
    const s = setup()
    store.put(share())
    does[what] = how
    expect(await s.stop(ID)).toEqual({ stopped: false })
    expect(calls).toContain('stopProcesses')
    const [r] = reload()
    expect([r.state, code(r)]).toEqual(['stopped', 'sharing.stopFailed'])
  })
  it('does not depend on the turns', async () => {
    const s = setup()
    store.put(share())
    does.interruptTurns = () => { throw new Error('x') }
    expect(await s.stop(ID)).toEqual({ stopped: true })
  })
  it('kills even when that cannot be put on record', async () => {
    const s = setup()
    store.put(share())
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    try {
      await expect(s.stop(ID)).rejects.toThrow('sharing.moving')
    } finally {
      thaw()
    }
    expect(calls).toEqual(DOWN)
  })
  it('kills again whatever the first time said', async () => {
    const s = setup()
    store.put(share())
    const says = [false, true]
    does.stopProcesses = () => says.shift()
    expect(await s.stop(ID)).toEqual({ stopped: true })
  })
})

describe('end', () => {
  it('keeps the profile, locked and without its keys', async () => {
    const s = setup()
    store.put(share())
    expect(await s.end(ID, { deleteProfile: false })).toEqual({ stopped: true })
    expect(calls).toEqual([...DOWN, 'forgetKeys'])
    expect(stateAt.interruptTurns).toBe('ending')
    expect(reload()).toEqual([])
  })
  it('deletes it after the kill when asked', async () => {
    const s = setup()
    store.put(share())
    expect(await s.end(ID, { deleteProfile: true })).toEqual({ stopped: true })
    expect(calls).toEqual([...DOWN, 'deleteProfile'])
    expect(reload()).toEqual([])
  })
  it('stays on record while its keys are left', async () => {
    const s = setup()
    store.put(share())
    does.forgetKeys = () => { throw new Error('x') }
    await expect(s.end(ID, { deleteProfile: false })).rejects.toThrow('x')
    expect(reload()).toMatchObject([{ state: 'ending' }])
  })
  it('deletes nothing while something still runs', async () => {
    const s = setup()
    store.put(share())
    does.stopProcesses = () => false
    expect(await s.end(ID, { deleteProfile: true })).toEqual({ stopped: false })
    expect(calls).not.toContain('deleteProfile')
    expect(reload()).toMatchObject([{ state: 'ending', deleteProfile: true }])
  })
  it('that cannot delete stays on record', async () => {
    const s = setup()
    store.put(share())
    does.deleteProfile = () => { throw new Error('in use') }
    await expect(s.end(ID, { deleteProfile: true })).rejects.toThrow('in use')
    expect(reload()).toMatchObject([{ state: 'ending' }])
  })
  it('can be tried again, and asked to delete after all', async () => {
    const s = setup()
    store.put(share({ state: 'ending', deleteProfile: false }))
    expect(await s.end(ID, { deleteProfile: true })).toEqual({ stopped: true })
    expect(calls).toContain('deleteProfile')
  })
})

describe('during a move', () => {
  it.each<[string, (s: ShareService) => Promise<unknown>]>([
    ['create', (s) => s.create(GUEST, 'kira', RULES)],
    ['update', (s) => s.update(ID, RULES)],
    ['end', (s) => s.end(ID, { deleteProfile: true })],
    ['start', (s) => s.start(ID)]
  ])('%s fails and does nothing', async (_what, act) => {
    const s = setup()
    store.put(share())
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    try {
      await expect(act(s)).rejects.toThrow('sharing.moving')
    } finally {
      thaw()
    }
    expect(calls).toEqual([])
    expect(reload()).toEqual([share()])
  })
})

describe('recover', () => {
  it('does nothing at all without a sharing.json', async () => {
    const s = setup()
    await s.recover()
    await s.checkPending()
    expect(calls).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('but when there are share profiles all the same, they are locked', async () => {
    const s = setup()
    host.shareProfiles = () => [`share-${ID}`]
    const locked: string[] = []
    does.lock = (p) => { locked.push(p) }
    await s.recover()
    expect(locked).toEqual([`share-${ID}`])
    expect(calls).toEqual(['lock', 'stopProcesses', 'stopProcesses'])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('clears away what was being made', async () => {
    store.put(share({ state: 'preparing' }))
    const s = setup()
    await s.recover()
    expect(calls).toEqual(['lock', 'stopProcesses', 'stopProcesses', 'deleteProfile'])
    expect(reload()).toEqual([])
  })
  it.each([[true, ['lock', 'stopProcesses', 'stopProcesses', 'deleteProfile']], [false, ['lock', 'stopProcesses', 'stopProcesses', 'forgetKeys']]])('finishes an ending (delete: %s)', async (deleteProfile, expected) => {
    store.put(share({ state: 'ending', deleteProfile }))
    const s = setup()
    await s.recover()
    expect(calls).toEqual(expected)
    expect(reload()).toEqual([])
  })
  it('stops what is left running of every share; none is ready before it was checked again', async () => {
    const ids = ['a', 'b', 'c'].map((c) => c.repeat(16))
    store.put(share({ id: ids[0], state: 'ready' }))
    store.put(share({ id: ids[1], state: 'stopped' }))
    store.put(share({ id: ids[2], state: 'stopped', reason: '⟦sharing.notChecked⟧{}' })) // halfway through a change
    const s = setup()
    const stopped: string[] = []
    does.stopProcesses = (id) => { stopped.push(id); return true }
    await s.recover()
    expect(stopped).toEqual(ids)
    expect(reload().map((x) => x.state)).toEqual(['stopped', 'stopped', 'stopped'])
    calls = []
    await s.checkPending()
    expect(reload().map((x) => x.state)).toEqual(['ready', 'stopped', 'ready'])
    expect(calls.filter((c) => c === 'writeFiles')).toHaveLength(2)
  })
  it('does not start again what was stopped while it waited for its check', async () => {
    store.put(share({ state: 'ready' }))
    const s = setup()
    await s.recover()
    let go = () => {}
    does.lock = () => new Promise<void>((r) => { go = r })
    const stopped = s.stop(ID)
    const checked = s.checkPending()
    await new Promise((r) => setTimeout(r, 20))
    go()
    expect(await stopped).toEqual({ stopped: true })
    await checked
    expect(reload()).toMatchObject([{ state: 'stopped', reason: null }])
    expect(calls).not.toContain('writeFiles')
  })
  it('locks a share profile that is not on record, and does not delete it', async () => {
    store.put(share({ state: 'stopped' }))
    const s = setup()
    const lost = 'd'.repeat(16)
    host.shareProfiles = () => [`share-${ID}`, `share-${lost}`]
    const seen: [string, string][] = []
    for (const op of ['lock', 'stopProcesses']) does[op] = (arg) => { seen.push([op, arg]); return true }
    await s.recover()
    expect(seen).toEqual([['stopProcesses', ID], ['lock', `share-${lost}`], ['stopProcesses', lost], ['stopProcesses', lost]])
    expect(calls).not.toContain('deleteProfile')
  })
  it('locks every share profile when the list is broken', async () => {
    fs.writeFileSync(join(dir, 'sharing.json'), '{')
    const s = setup()
    host.shareProfiles = () => [`share-${ID}`]
    await expect(s.recover()).rejects.toThrow('sharing.storeBroken')
    expect(calls).toEqual(['lock', 'stopProcesses', 'stopProcesses'])
  })
  it('goes on when one share cannot be dealt with', async () => {
    store.put(share({ id: 'a'.repeat(16), state: 'preparing' }))
    store.put(share({ id: 'b'.repeat(16), state: 'ending', deleteProfile: false }))
    const s = setup()
    does.deleteProfile = () => { throw new Error('x') }
    await s.recover()
    expect(reload()).toMatchObject([{ id: 'a'.repeat(16), state: 'preparing' }])
  })
  it('deletes nothing of a share that something still runs of', async () => {
    store.put(share({ state: 'preparing' }))
    const s = setup()
    does.stopProcesses = () => false
    await s.recover()
    expect(calls).not.toContain('deleteProfile')
    expect(reload()).toMatchObject([{ state: 'preparing' }])
  })
  it.each(['stop', 'end'] as const)('what is to %s meanwhile is taken down at once, however long that takes', async (how) => {
    const [slow, other] = ['a', 'b'].map((c) => c.repeat(16))
    store.put(share({ id: slow, profile: `share-${slow}`, state: 'stopped' }))
    store.put(share({ id: other, profile: `share-${other}`, state: 'ready' }))
    const s = setup()
    let go = () => {}
    const seen: string[] = []
    does.lock = (p) => { seen.push(p) }
    does.stopProcesses = (id) => (id === slow ? new Promise((r) => { go = () => r(true) }) : (seen.push(id), true))
    const recovered = s.recover()
    const done = how === 'stop' ? s.stop(other) : s.end(other, { deleteProfile: true })
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toEqual([`share-${other}`, other, other])
    expect(reload().find((x) => x.id === other)).toMatchObject(how === 'stop' ? { state: 'stopped', reason: null } : { state: 'ending', deleteProfile: true })
    const put = vi.spyOn(store, 'put')
    go()
    await recovered
    expect(await done).toEqual({ stopped: true })
    expect(put.mock.calls.map(([x]) => x.state)).not.toContain('ready')
    expect(put.mock.calls.map(([x]) => x.reason).filter(Boolean)).toEqual([]) // recovery goes by what the record says by then
    expect(reload().map((x) => [x.id, x.state])).toEqual(how === 'stop' ? [[slow, 'stopped'], [other, 'stopped']] : [[slow, 'stopped']])
  })
  it('comes before everything else', async () => {
    store.put(share({ state: 'stopped' }))
    const s = setup()
    let go = () => {}
    does.stopProcesses = () => new Promise((r) => { go = () => r(true) })
    const recovered = s.recover()
    const started = s.start(ID)
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual(['stopProcesses'])
    delete does.stopProcesses
    go()
    await recovered
    expect(await started).toMatchObject({ state: 'ready' })
  })
})

describe('when the engine’s server goes down or is another', () => {
  it('no share is ready from that moment on, and each is checked again once it runs', async () => {
    const ids = ['a', 'b', 'c'].map((c) => c.repeat(16))
    const s = setup()
    store.put(share({ id: ids[0] }))
    store.put(share({ id: ids[1], state: 'stopped' }))
    store.put(share({ id: ids[2], state: 'stopped', reason: '⟦sharing.checkFailed⟧{}' }))
    serve = null
    void s.serveChanged()
    expect(reload().map((x) => [x.state, code(x)])).toEqual([['stopped', 'sharing.notChecked'], ['stopped', null], ['stopped', 'sharing.checkFailed']])
    await s.serveChanged()
    expect(calls).toEqual([])
    serve = 2
    await s.serveChanged()
    expect(reload().map((x) => x.state)).toEqual(['ready', 'stopped', 'ready'])
  })
  it.each([['engine.stillStarting', 'ready'], ['sharing.folderTaken', 'stopped']])('one stopped for %s is then %s', async (reason, state) => {
    const s = setup()
    store.put(share({ state: 'stopped', reason: `⟦${reason}⟧{}` }))
    await s.serveChanged()
    expect(reload()).toMatchObject([{ state }])
  })
  it('that also holds for one that was replaced without a pause', async () => {
    const s = setup()
    store.put(share())
    serve = 2
    void s.serveChanged()
    expect(reload()).toMatchObject([{ state: 'stopped' }])
  })
  it('a check that was going on does not make one ready', async () => {
    const s = setup()
    store.put(share({ state: 'stopped' }))
    let go = () => {}
    does.loaded = () => new Promise((r) => { go = () => r(true) })
    const started = s.start(ID)
    await new Promise((r) => setTimeout(r, 20))
    delete does.loaded
    serve = 2
    const again = s.serveChanged()
    go()
    expect(code(await started)).toBe('sharing.notChecked')
    await again
    expect(reload()).toMatchObject([{ state: 'ready' }])
  })
  it('ready on the disk alone is not ready', async () => {
    const s = setup()
    store.put(share())
    expect(s.list()).toMatchObject([{ state: 'stopped', reason: expect.stringContaining('notChecked') }])
    await s.checkPending()
    expect(s.list()).toMatchObject([{ state: 'ready', reason: null }])
    serve = 2
    expect(s.list()).toMatchObject([{ state: 'stopped' }])
    serve = null
    expect(s.list()).toMatchObject([{ state: 'stopped' }])
  })
  const two = async () => {
    const ids = ['a', 'b'].map((c) => c.repeat(16))
    const s = setup()
    for (const id of ids) store.put(share({ id, state: 'stopped' }))
    for (const id of ids) await s.start(id)
    expect(s.list().map((x) => x.state)).toEqual(['ready', 'ready'])
    return s
  }
  it.each(['a move', 'one that cannot be written'])('no share stays ready because of %s', async (what) => {
    const s = await two()
    const thaw = what === 'a move' ? freezeStateFiles([join(dir, 'prefs.json')]) : () => vi.mocked(store.put).mockRestore()
    if (what !== 'a move') {
      vi.spyOn(store, 'put').mockImplementationOnce(() => { throw new Error('ENOSPC') })
    }
    try {
      serve = null
      await s.serveChanged()
      serve = 2
      expect(s.list().map((x) => [x.state, code(x)])).toEqual(Array(2).fill(['stopped', 'sharing.notChecked']))
      expect(reload().map((x) => x.state)).toEqual(what === 'a move' ? ['ready', 'ready'] : ['ready', 'stopped'])
      if (what === 'a move') {
        await s.serveChanged()
        expect(s.list().map((x) => x.state)).toEqual(['stopped', 'stopped'])
      }
    } finally {
      thaw()
    }
    await s.serveChanged()
    expect(s.list().map((x) => x.state)).toEqual(['ready', 'ready'])
  })
  it('nor one that the owner stops meanwhile', async () => {
    const s = setup()
    store.put(share({ state: 'stopped' }))
    await s.start(ID)
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    await expect(s.stop(ID)).rejects.toThrow('sharing.moving')
    thaw()
    expect(s.list()).toMatchObject([{ state: 'stopped' }])
  })
  it('one that was checked in this server is not checked twice', async () => {
    const s = setup()
    store.put(share({ state: 'stopped', reason: '⟦sharing.notChecked⟧{}' }))
    await Promise.all([s.serveChanged(), s.checkPending(), s.serveChanged()])
    await s.serveChanged()
    expect(calls.filter((c) => c === 'writeFiles')).toHaveLength(1)
    expect(s.list()).toMatchObject([{ state: 'ready' }])
  })
  it('nothing at all happens without a sharing.json', async () => {
    await setup().serveChanged()
    expect(calls).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('onChange', () => {
  /** What listeners hear, and what the list says at that very moment. */
  const listen = (s: ShareService) => {
    const heard: string[] = []
    s.onChange((id) => heard.push(`${id === ID ? '' : `${id} `}${s.get(id)?.state ?? 'gone'}`))
    return heard
  }
  it('is called after every change, when the list already says so', async () => {
    const s = setup()
    store.put(share({ state: 'stopped' }))
    const heard = listen(s)
    await s.start(ID)
    expect(heard).toEqual(['stopped', 'ready'])
    await s.update(ID, { ...RULES, webSearch: true })
    expect(heard.splice(0)).toEqual(['stopped', 'ready', 'stopped', 'ready'])
    await s.stop(ID)
    expect(heard.splice(0)).toEqual(['stopped'])
    await s.end(ID, { deleteProfile: false })
    expect(heard.splice(0)).toEqual(['ending', 'gone'])
    const made = await s.create(GUEST, 'kira', RULES)
    expect(heard).toEqual([`${made.id} preparing`, `${made.id} ready`])
  })
  it('is called when ready is taken away, even if that cannot be stored', async () => {
    const s = setup()
    store.put(share({ state: 'stopped' }))
    await s.start(ID)
    const heard = listen(s)
    serve = null
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    await s.serveChanged()
    thaw()
    expect(heard).toEqual(['stopped'])
  })
  it('a listener that fails stops nothing, and one can be taken off', async () => {
    const s = setup()
    store.put(share({ state: 'stopped' }))
    s.onChange(() => { throw new Error('x') })
    const off = s.onChange(() => calls.push('heard'))
    off()
    expect(await s.start(ID)).toMatchObject({ state: 'ready' })
    expect(calls).not.toContain('heard')
  })
})

describe('what takes access away', () => {
  const full: Partial<Share> = { webSearch: true, mcp: ['notes'] }
  /** A share that is ready, and a change of its rules that hangs in its check. */
  const hanging = async (what = 'loaded') => {
    const s = setup()
    store.put(share({ ...full, state: 'stopped' }))
    await s.start(ID)
    let go = () => {}
    does[what] = () => new Promise((r) => { go = () => r(true) })
    const updated = s.update(ID, { ...RULES, mcp: ['notes'], dailyLimit: 9 })
    await new Promise((r) => setTimeout(r, 20))
    delete does[what]
    calls = []
    return { s, updated, go: () => go() }
  }
  it.each(['stop', 'end'] as const)('%s does not wait for a check', async (how) => {
    const { s, updated, go } = await hanging()
    expect(how === 'stop' ? await s.stop(ID) : await s.end(ID, { deleteProfile: true })).toEqual({ stopped: true })
    expect(calls.slice(0, 2)).toEqual(['interruptTurns', 'lock'])
    await updated
    const done = calls.length
    go()
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toHaveLength(done)
    expect(reload().map((x) => [x.state, x.dailyLimit, code(x)])).toEqual(how === 'stop' ? [['stopped', 9, null]] : [])
  }, 5_000)
  it('it is not ready from that very moment on', async () => {
    const { s } = await hanging()
    const heard: string[] = []
    s.onChange(() => heard.push(s.get(ID)!.state))
    const ended = s.end(ID, { deleteProfile: false })
    await Promise.resolve()
    await Promise.resolve()
    expect(heard).toEqual(['ending'])
    await ended
  })
  it('waits for what still writes, and locks after it', async () => {
    const { s, updated, go } = await hanging('writeFiles')
    let done = false
    const stopped = s.stop(ID).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual(DOWN) // at once
    expect(done).toBe(false)
    go()
    await Promise.all([stopped, updated])
    expect(calls).toEqual([...DOWN, ...DOWN])
    expect(reload()).toMatchObject([{ state: 'stopped', reason: null }])
  })
  it('a start that waited is not done any more, one that came later is', async () => {
    const { s } = await hanging()
    const early = s.start(ID)
    await s.stop(ID)
    expect((await early).state).toBe('stopped')
    expect(calls).not.toContain('writeFiles')
    expect((await s.start(ID)).state).toBe('ready')
  })
  it('a share that is being made is stopped, or ended', async () => {
    for (const how of ['stop', 'end'] as const) {
      const s = setup()
      does.loaded = () => new Promise(() => undefined)
      const made = s.create(GUEST, 'kira', RULES)
      await new Promise((r) => setTimeout(r, 20))
      const { id } = s.list().at(-1)!
      expect(how === 'stop' ? await s.stop(id) : await s.end(id, { deleteProfile: true })).toEqual({ stopped: true })
      await made
      expect(s.get(id)?.state ?? null).toBe(how === 'stop' ? 'stopped' : null)
    }
  })
  it.each(['lock', 'forgetKeys'])('an end that deletes, asked for while one that keeps is at %s', async (at) => {
    const s = setup()
    store.put(share())
    let go = () => {}
    does[at] = () => new Promise<void>((r) => { go = r })
    const keeps = s.end(ID, { deleteProfile: false })
    await new Promise((r) => setTimeout(r, 20))
    const first = go
    delete does[at]
    const deletes = s.end(ID, { deleteProfile: true })
    await new Promise((r) => setTimeout(r, 20))
    first()
    expect([await keeps, await deletes]).toEqual([{ stopped: true }, { stopped: true }])
    expect(calls.filter((c) => c === 'deleteProfile')).toHaveLength(1)
    expect(reload()).toEqual([])
  })
  it('one that deletes is not forgotten when the one before it could not stop everything', async () => {
    const s = setup()
    store.put(share())
    let go = () => {}
    does.stopProcesses = () => new Promise((r) => { go = () => r(false) })
    const keeps = s.end(ID, { deleteProfile: false })
    await new Promise((r) => setTimeout(r, 20))
    does.stopProcesses = () => false
    const deletes = s.end(ID, { deleteProfile: true })
    go()
    await Promise.all([keeps, deletes])
    expect(reload()).toMatchObject([{ state: 'ending', deleteProfile: true }])
  })
  it.each(['in one go', 'during recover'])('the last of stop and start counts (%s)', async (when) => {
    for (const last of ['ready', 'stopped']) {
      const s = setup()
      store.put(share({ state: 'stopped' }))
      let go = () => {}
      if (when !== 'in one go') {
        does.stopProcesses = () => new Promise((r) => { go = () => r(true) })
        void s.recover()
        await new Promise((r) => setTimeout(r, 5))
        delete does.stopProcesses
      }
      const acts = last === 'ready' ? [s.start(ID), s.stop(ID), s.start(ID)] : [s.stop(ID), s.start(ID), s.stop(ID)]
      go()
      await Promise.all(acts)
      expect(s.list().map((x) => x.state)).toEqual([last])
    }
  })
  it('an end that deletes is done also when that cannot be stored', async () => {
    const s = setup()
    store.put(share())
    let go = () => {}
    does.lock = () => new Promise<void>((r) => { go = r })
    const keeps = s.end(ID, { deleteProfile: false })
    await new Promise((r) => setTimeout(r, 20))
    const first = go
    delete does.lock
    vi.spyOn(store, 'put').mockImplementationOnce(() => { throw new Error('ENOSPC') })
    const deletes = s.end(ID, { deleteProfile: true })
    await new Promise((r) => setTimeout(r, 20))
    first()
    expect([await keeps, await deletes]).toEqual([{ stopped: true }, { stopped: true }])
    expect(calls.filter((c) => c === 'deleteProfile')).toHaveLength(1)
  })
  it('once its profile is to be deleted, it is', async () => {
    const s = setup()
    store.put(share({ state: 'ending', deleteProfile: true }))
    await s.end(ID, { deleteProfile: false })
    expect(calls).toContain('deleteProfile')
  })
})

describe('get', () => {
  it('gives the share as it is, or null', () => {
    const s = setup()
    store.put(share())
    expect(s.get(ID)).toMatchObject({ id: ID, state: 'stopped' })
    expect(s.get('nope')).toBeNull()
  })
})

describe('create with an id', () => {
  it('takes it, once', async () => {
    const s = setup()
    expect(await s.create(GUEST, 'kira', RULES, ID)).toMatchObject({ id: ID, profile: `share-${ID}` })
    await expect(s.create({ id: 'g2', name: 'Bob' }, 'kira', RULES, ID)).rejects.toThrow('sharing.usedId')
    await s.end(ID, { deleteProfile: false })
    await expect(s.create(GUEST, 'kira', RULES, ID)).rejects.toThrow('sharing.usedId')
  })
})

describe('the queue', () => {
  it('runs two calls on one share one after the other, and those on two shares at once', async () => {
    const other = 'f'.repeat(16)
    store.put(share({ state: 'stopped' }))
    store.put(share({ id: other, state: 'stopped' }))
    const s = setup()
    const waiting: (() => void)[] = []
    does.loaded = () => new Promise((r) => waiting.push(() => r(true)))
    const first = s.start(ID)
    const second = s.start(ID)
    const third = s.start(other)
    await new Promise((r) => setTimeout(r, 20))
    expect(waiting).toHaveLength(2)
    expect(calls).not.toContain('interruptTurns')
    delete does.loaded
    waiting.forEach((go) => go())
    expect((await first).state).toBe('ready')
    expect((await second).state).toBe('ready')
    expect((await third).state).toBe('ready')
    expect(calls).toContain('interruptTurns')
  })
  it('goes on after a failure', async () => {
    store.put(share({ state: 'stopped' }))
    const s = setup()
    const bad = s.start('nope')
    await expect(bad).rejects.toThrow()
    const failing = s.update(ID, { ...RULES, folder: { path: '/x', write: true } })
    host.checkFolder = () => { throw new Error('x') }
    await expect(failing).rejects.toThrow('x')
    expect(await s.stop(ID)).toEqual({ stopped: true })
  })
})
