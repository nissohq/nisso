// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { join } from 'node:path'
import { isolateHome, tempUserData } from './fixtures'
import type { EngineLock, PackKind, PackRef } from './lock'
import { builtinLayout, type BuiltinLayout } from './paths'
import { defaultEngineState, readEngineState, writeEngineState, type EngineState } from './state'
import { BACKUP_TIMEOUT_MS, type CliResult, type Engine, type EngineStatus } from './types'
import { BACKUP_OUTPUT_FLAG, clearUpgradeFailure, prefetchForUpdate, prefetchMemory, prefetchPinned, runEngineUpgrade, switchMemoryPack, upgradeAtLaunch } from './upgrade'

const DAY = 24 * 60 * 60 * 1000
const PLATFORM = { platform: 'darwin', arch: 'arm64' }
const REF = (id: string): PackRef => ({ id, url: `https://example.invalid/${id}.tar`, sha256: 'a'.repeat(64), size: 10 })
const lockWith = (core: string | null): EngineLock => ({
  schema: 1,
  hermes: { tag: 'v0.23.6', commit: 'fe1a921' },
  hindsight: { version: '0.9.1' },
  python: { hermes: '3.14', hindsight: '3.12' },
  external: { tested: { min: '0.23.0', maxExclusive: '0.25.0' } },
  packs: core ? { 'darwin-arm64': { core: REF(core), memory: null } } : {}
})

let layout: BuiltinLayout
let calls: string[]

beforeEach(() => {
  isolateHome()
  layout = builtinLayout(tempUserData())
  fs.mkdirSync(layout.root, { recursive: true })
  calls = []
})

/** A runnable, installed pack dir (pack.json + the self-test marker). */
function pack(id: string) {
  const dir = layout.runtime(id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify({
    id, kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'bin/hermes' },
    audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  fs.writeFileSync(join(dir, '.selftest-ok'), id)
}

function setState(core: Partial<EngineState['core']>, extra: Partial<EngineState> = {}) {
  const d = defaultEngineState()
  writeEngineState(layout, { ...d, ...extra, core: { ...d.core, ...core } })
}

function homeFile(text: string) {
  fs.mkdirSync(layout.home, { recursive: true })
  fs.writeFileSync(join(layout.home, 'state.db'), text)
}
const homeText = () => fs.readFileSync(join(layout.home, 'state.db'), 'utf8')

/**
 * A built-in-like engine. start(): the active pack's serve gets healthy when it is in `healthy`; a pack in
 * `memoryDown` has a healthy core but a degraded Hindsight. A started new pack "migrates" the home.
 */
function fakeEngine(o: { healthy: string[]; memoryDown?: string[]; backupCode?: number; writeBackup?: boolean }) {
  const ev = new EventEmitter()
  let status: EngineStatus = 'stopped'
  let detail: string | null = null
  let core = false
  const cliArgs: string[][] = []
  const limits: (number | undefined)[] = []
  const set = (s: EngineStatus, d: string | null, c: boolean) => {
    status = s
    detail = d
    core = c
    ev.emit('status', s)
  }
  const engine: Engine = {
    mode: 'builtin',
    owned: true,
    home: () => layout.home,
    profileDir: () => layout.home,
    baseUrl: async () => 'http://127.0.0.1:51001',
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:51002', bankId: null }),
    status: () => status,
    statusDetail: () => detail,
    coreHealthy: () => core,
    on(_e, cb) {
      ev.on('status', cb)
      return () => ev.off('status', cb)
    },
    async start() {
      calls.push('start')
      const active = readEngineState(layout).core.active ?? ''
      if (fs.existsSync(join(layout.home, 'state.db'))) fs.writeFileSync(join(layout.home, 'state.db'), `migrated-by-${active}`)
      set('starting', null, false)
      setTimeout(() => {
        if (o.healthy.includes(active)) set('running', null, true)
        else if (o.memoryDown?.includes(active)) set('degraded', 'engine.childDegraded', true)
        else set('degraded', 'engine.childDegraded', false)
      }, 5)
    },
    async stop() {
      calls.push('stop')
      set('stopped', null, false)
    },
    async restartBackend() {},
    async version() {
      return { engine: '0.23.6', hindsight: null }
    },
    async cli(args: string[], opts?: { timeoutMs?: number }): Promise<CliResult> {
      limits.push(opts?.timeoutMs)
      calls.push(`cli:${args[0]}`)
      cliArgs.push(args)
      const out = args[args.indexOf(BACKUP_OUTPUT_FLAG) + 1]
      if ((o.backupCode ?? 0) === 0 && o.writeBackup !== false && out) fs.writeFileSync(out, 'backup')
      return { code: o.backupCode ?? 0, stdout: '', stderr: '' }
    }
  }
  return { engine, cliArgs, limits }
}

const run = (engine: Engine, core: string | null, extra: { now?: () => number; signal?: AbortSignal; waitRunningMs?: number } = {}) =>
  upgradeAtLaunch({ layout, lock: lockWith(core), engine, waitRunningMs: 200, platform: PLATFORM, ...extra })

describe('upgradeAtLaunch', () => {
  it('skipped without a pinned core or an active pack (a first install is the wizard\'s job)', async () => {
    const { engine } = fakeEngine({ healthy: [] })
    pack('e-old')
    setState({ active: 'e-old' })
    expect(await run(engine, null)).toBe('skipped')
    setState({ active: null })
    expect(await run(engine, 'e-new')).toBe('skipped')
    expect(calls).toEqual([])
  })

  it('none when pinned equals active', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-old')).toBe('none')
    expect(calls).toEqual([])
  })

  it('a pinned pack that is not downloaded yet: download in the background, nothing else now', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    setState({ active: 'e-old' })
    const before = fs.readFileSync(layout.stateFile, 'utf8')
    expect(await run(engine, 'e-new')).toBe('download')
    expect(calls).toEqual([])
    expect(fs.readFileSync(layout.stateFile, 'utf8')).toBe(before)
  })

  it('upgrades: backup to an explicit path, stop, snapshot, switch, start, commit', async () => {
    const { engine, cliArgs, limits } = fakeEngine({ healthy: ['e-new'] })
    pack('e-old')
    pack('e-new')
    homeFile('v1')
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-new', { now: () => 5 * DAY })).toBe('upgraded')
    // The usual minute of a command is too short for a large home.
    expect(limits).toEqual([BACKUP_TIMEOUT_MS])
    expect(calls).toEqual(['cli:backup', 'stop', 'start'])
    const args = cliArgs[0]
    // Pinned v0.23.6: `--quick` ignores `--output` (it writes <home>/state-snapshots), and a full backup appends `.zip`
    // to any other suffix (hermes_cli/main.py:1972-1979, hermes_cli/backup.py:457-475). So: a full backup to a .zip path.
    expect(BACKUP_OUTPUT_FLAG).toBe('--output')
    expect(args).toEqual(['backup', BACKUP_OUTPUT_FLAG, args[2]])
    const out = args[args.indexOf(BACKUP_OUTPUT_FLAG) + 1]
    expect(out.startsWith(layout.backups + '/')).toBe(true)
    expect(out.endsWith('.zip')).toBe(true)
    expect(fs.existsSync(out)).toBe(true)
    const s = readEngineState(layout)
    expect(s.core).toMatchObject({ active: 'e-new', previous: 'e-old', activatedAt: 5 * DAY, verifying: null })
    expect(s.upgradeFailed).toBeNull()
    // The snapshot of the home before the switch.
    const snaps = fs.readdirSync(layout.snapshots)
    expect(snaps).toHaveLength(1)
    expect(snaps[0].startsWith('e-old-')).toBe(true)
    expect(fs.readFileSync(join(layout.snapshots, snaps[0], 'state.db'), 'utf8')).toBe('v1')
  })

  it('backup failure (or no backup file) switches nothing', async () => {
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-old', activatedAt: 7 })
    const before = fs.readFileSync(layout.stateFile, 'utf8')
    expect(await run(fakeEngine({ healthy: ['e-new'], backupCode: 1 }).engine, 'e-new')).toBe('skipped')
    expect(await run(fakeEngine({ healthy: ['e-new'], writeBackup: false }).engine, 'e-new')).toBe('skipped')
    expect(calls).toEqual(['cli:backup', 'cli:backup'])
    expect(fs.readFileSync(layout.stateFile, 'utf8')).toBe(before)
  })

  it('new pack not healthy rolls back to the old pack and the home snapshot, and records the failure', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    pack('e-new')
    homeFile('v1')
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-new', { now: () => 9 * DAY })).toBe('rolled-back')
    expect(calls).toEqual(['cli:backup', 'stop', 'start', 'stop', 'start'])
    const s = readEngineState(layout)
    expect(s.core).toMatchObject({ active: 'e-old', previous: 'e-new', verifying: null })
    expect(s.upgradeFailed).toEqual({ target: 'e-new', failedAt: 9 * DAY })
    // The new pack's migration is undone; the old pack started on the restored home.
    expect(homeText()).toBe('migrated-by-e-old')
  })

  it('a failed target is never retried automatically, only after a manual clear', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-old' }, { upgradeFailed: { target: 'e-new', failedAt: 1 } })
    expect(await run(engine, 'e-new')).toBe('blocked')
    expect(calls).toEqual([])
    clearUpgradeFailure(layout)
    expect(await run(engine, 'e-new')).toBe('upgraded')
  })

  it('a degraded memory (Hindsight) does not roll back the core', async () => {
    const { engine } = fakeEngine({ healthy: [], memoryDown: ['e-new'] })
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-new')).toBe('upgraded')
  })

  it('crash mid-upgrade: a pending verify marker is resumed; unhealthy rolls back with the snapshot', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    pack('e-new')
    homeFile('migrated-by-e-new')
    fs.mkdirSync(join(layout.snapshots, 'e-old-1'), { recursive: true })
    fs.writeFileSync(join(layout.snapshots, 'e-old-1', 'state.db'), 'v1')
    setState({ active: 'e-new', previous: 'e-old', activatedAt: 1, verifying: 'e-new', snapshot: 'e-old-1' })
    expect(await run(engine, 'e-new')).toBe('rolled-back')
    expect(calls).toEqual(['start', 'stop', 'start'])
    expect(readEngineState(layout).core).toMatchObject({ active: 'e-old', verifying: null })
    expect(homeText()).toBe('migrated-by-e-old')
  })

  it('crash mid-upgrade: a healthy new pack is committed', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-new', previous: 'e-old', activatedAt: 1, verifying: 'e-new', snapshot: null })
    expect(await run(engine, 'e-new')).toBe('upgraded')
    expect(readEngineState(layout).core).toMatchObject({ active: 'e-new', previous: 'e-old', verifying: null })
  })

  it('an abort during the wait keeps the verify marker for the next launch and starts nothing more', async () => {
    const { engine } = fakeEngine({ healthy: [] })
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-old' })
    const ctl = new AbortController()
    const p = run(engine, 'e-new', { waitRunningMs: 5_000, signal: ctl.signal })
    await new Promise((r) => setTimeout(r, 30))
    ctl.abort()
    expect(await p).toBe('skipped')
    expect(calls).toEqual(['cli:backup', 'stop', 'start'])
    expect(readEngineState(layout).core).toMatchObject({ active: 'e-new', verifying: 'e-new' })
  })

  it('a missing active pack is replaced by the installed pinned one without a backup', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-new')
    setState({ active: 'e-gone' })
    expect(await run(engine, 'e-new')).toBe('repaired')
    expect(calls).toEqual([])
    expect(readEngineState(layout).core).toMatchObject({ active: 'e-new', verifying: null })
  })

  it('a rollback restores through home.tmp and leaves none behind', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    pack('e-new')
    homeFile('v1')
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-new')).toBe('rolled-back')
    expect(fs.existsSync(`${layout.home}.tmp`)).toBe(false)
    expect(readEngineState(layout).core).toMatchObject({ verifying: null, snapshot: null, rollingBack: false })
  })

  const crashedRollback = (homeState: 'gone' | 'intact') => {
    pack('e-old')
    pack('e-new')
    fs.mkdirSync(join(layout.snapshots, 'e-old-1'), { recursive: true })
    fs.writeFileSync(join(layout.snapshots, 'e-old-1', 'state.db'), 'v1')
    fs.mkdirSync(`${layout.home}.tmp`, { recursive: true })
    if (homeState === 'gone') {
      // Crashed after removing home, before the rename: home.tmp is the complete copy.
      fs.writeFileSync(join(`${layout.home}.tmp`, 'state.db'), 'v1')
    } else {
      // Crashed while copying: home is untouched, home.tmp is partial.
      homeFile('migrated-by-e-new')
      fs.writeFileSync(join(`${layout.home}.tmp`, 'partial'), 'x')
    }
    setState({ active: 'e-new', previous: 'e-old', activatedAt: 1, verifying: 'e-new', snapshot: 'e-old-1', rollingBack: true })
  }

  it('crash after removing home, before the rename: the launch finishes the restore and the rollback', async () => {
    crashedRollback('gone')
    const { engine } = fakeEngine({ healthy: ['e-old', 'e-new'] })
    expect(await run(engine, 'e-new', { now: () => 3 })).toBe('rolled-back')
    expect(calls).toEqual(['start'])
    expect(homeText()).toBe('migrated-by-e-old')
    expect(fs.existsSync(`${layout.home}.tmp`)).toBe(false)
    const s = readEngineState(layout)
    expect(s.core).toMatchObject({ active: 'e-old', previous: 'e-new', verifying: null, snapshot: null, rollingBack: false })
    expect(s.upgradeFailed).toEqual({ target: 'e-new', failedAt: 3 })
  })

  it('crash while copying the snapshot: the partial home.tmp goes, the restore runs again from the snapshot', async () => {
    crashedRollback('intact')
    const { engine } = fakeEngine({ healthy: ['e-old', 'e-new'] })
    expect(await run(engine, 'e-new')).toBe('rolled-back')
    expect(homeText()).toBe('migrated-by-e-old')
    expect(fs.existsSync(join(layout.home, 'partial'))).toBe(false)
    expect(fs.existsSync(`${layout.home}.tmp`)).toBe(false)
  })

  it('a leftover home.tmp without a pending rollback is removed at launch, home untouched', async () => {
    const { engine } = fakeEngine({ healthy: ['e-old'] })
    pack('e-old')
    homeFile('v1')
    fs.mkdirSync(`${layout.home}.tmp`, { recursive: true })
    setState({ active: 'e-old' })
    expect(await run(engine, 'e-old')).toBe('none')
    expect(fs.existsSync(`${layout.home}.tmp`)).toBe(false)
    expect(homeText()).toBe('v1')
  })

  it('a switch removes the overwritten previous pack dir, never a referenced one', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-older')
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-old', previous: 'e-older' })
    expect(await run(engine, 'e-new')).toBe('upgraded')
    expect(fs.existsSync(layout.runtime('e-older'))).toBe(false)
    expect(fs.existsSync(layout.runtime('e-old'))).toBe(true)
    expect(fs.existsSync(layout.runtime('e-new'))).toBe(true)
  })

  it('a repair drops the unreferenced previous pack dir too', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-older')
    pack('e-new')
    setState({ active: 'e-gone', previous: 'e-older' })
    expect(await run(engine, 'e-new')).toBe('repaired')
    expect(fs.existsSync(layout.runtime('e-older'))).toBe(false)
  })

  it('a previous that is still the memory pack or the active one is kept', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    pack('e-old')
    pack('e-new')
    fs.mkdirSync(layout.runtime('e-mem'), { recursive: true })
    setState({ active: 'e-old', previous: 'e-mem' }, { memory: { active: 'e-mem' } })
    expect(await run(engine, 'e-new')).toBe('upgraded')
    expect(fs.existsSync(layout.runtime('e-mem'))).toBe(true)
  })

  it('backups and snapshots keep the last 2', async () => {
    pack('e-old')
    pack('e-new')
    homeFile('v1')
    fs.mkdirSync(layout.backups, { recursive: true })
    fs.mkdirSync(layout.snapshots, { recursive: true })
    for (const [i, n] of ['a', 'b', 'c'].entries()) {
      fs.writeFileSync(join(layout.backups, `${n}.zip`), n)
      fs.mkdirSync(join(layout.snapshots, `e-x-${n}`))
      const t = new Date(Date.now() - (10 - i) * 60_000)
      fs.utimesSync(join(layout.backups, `${n}.zip`), t, t)
      fs.utimesSync(join(layout.snapshots, `e-x-${n}`), t, t)
    }
    setState({ active: 'e-old' })
    expect(await run(fakeEngine({ healthy: ['e-new'] }).engine, 'e-new')).toBe('upgraded')
    expect(fs.readdirSync(layout.backups)).toHaveLength(2)
    expect(fs.readdirSync(layout.backups)).toContain('c.zip')
    expect(fs.readdirSync(layout.snapshots).sort()).toEqual([expect.stringMatching(/^e-old-/), 'e-x-c'].sort())
  })

  it('old pack is removed only after 7 healthy days', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    const t0 = 100 * DAY
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-new', previous: 'e-old', activatedAt: t0 }, { lastHealthyAt: t0 + 60_000 })
    expect(await run(engine, 'e-new', { now: () => t0 + 6 * DAY })).toBe('none')
    expect(fs.existsSync(layout.runtime('e-old'))).toBe(true)
    expect(await run(engine, 'e-new', { now: () => t0 + 8 * DAY })).toBe('none')
    expect(fs.existsSync(layout.runtime('e-old'))).toBe(false)
    expect(readEngineState(layout).core.previous).toBe(null)
  })

  it('the old pack stays after 7 days when the new one was never healthy, and cleanup never removes the active pack', async () => {
    const { engine } = fakeEngine({ healthy: ['e-new'] })
    const t0 = 100 * DAY
    pack('e-old')
    pack('e-new')
    setState({ active: 'e-new', previous: 'e-old', activatedAt: t0 }, { lastHealthyAt: t0 - 1 })
    await run(engine, 'e-new', { now: () => t0 + 8 * DAY })
    expect(fs.existsSync(layout.runtime('e-old'))).toBe(true)
    setState({ active: 'e-new', previous: 'e-new', activatedAt: 1 }, { lastHealthyAt: 2 })
    await run(engine, 'e-new', { now: () => 30 * DAY })
    expect(fs.existsSync(layout.runtime('e-new'))).toBe(true)
  })
})

describe('prefetchPinned', () => {
  const install = async (ref: PackRef, kind: PackKind) => {
    calls.push(`install:${kind}:${ref.id}`)
    return { packId: ref.id }
  }
  const prefetch = () => prefetchPinned({ layout, lock: lockWith('e-new'), install, platform: PLATFORM })

  it('downloads the pinned core pack when it is not installed', async () => {
    pack('e-old')
    setState({ active: 'e-old' })
    expect(await prefetch()).toBe(true)
    expect(calls).toEqual(['install:core:e-new'])
  })

  it('does nothing when it is installed, active, or a failed target', async () => {
    pack('e-old')
    setState({ active: 'e-new' })
    expect(await prefetch()).toBe(false)
    setState({ active: 'e-old' }, { upgradeFailed: { target: 'e-new', failedAt: 1 } })
    expect(await prefetch()).toBe(false)
    pack('e-new')
    setState({ active: 'e-old' })
    expect(await prefetch()).toBe(false)
    expect(calls).toEqual([])
  })
})

describe('the memory pack', () => {
  function memoryPack(id: string, version = '0.9.1', tested = true) {
    const dir = layout.runtime(id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify({
      id, kind: 'memory', hindsight: { version, python: 'bin/python3', cmd: ['{python}'], health: '/health' },
      audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
    }))
    if (tested) fs.writeFileSync(join(dir, '.selftest-ok'), id)
  }
  const lock = (): EngineLock => ({ ...lockWith('e-core'), packs: { 'darwin-arm64': { core: REF('e-core'), memory: REF('e-mem-new') } } })
  const o = () => ({ layout, lock: lock(), platform: PLATFORM })
  const install = async (ref: PackRef, kind: PackKind) => {
    calls.push(`install:${kind}:${ref.id}`)
    return { packId: ref.id }
  }
  const active = () => readEngineState(layout).memory.active

  it('a rebuilt pack is downloaded first and takes over at the next launch; the old one goes', async () => {
    memoryPack('e-mem-old')
    setState({ active: 'e-core' }, { memory: { active: 'e-mem-old' } })
    expect(switchMemoryPack(o())).toBe(false)
    expect(await prefetchMemory({ ...o(), install })).toBe(true)
    expect(calls).toEqual(['install:memory:e-mem-new'])
    memoryPack('e-mem-new', '0.9.1', false)
    expect(switchMemoryPack(o())).toBe(false)
    memoryPack('e-mem-new')
    expect(await prefetchMemory({ ...o(), install })).toBe(false)
    expect(switchMemoryPack(o())).toBe(true)
    expect(active()).toBe('e-mem-new')
    expect(fs.existsSync(layout.runtime('e-mem-old'))).toBe(false)
    expect(readEngineState(layout).core.active).toBe('e-core')
    expect(switchMemoryPack(o())).toBe(false)
  })

  it('the local embedder is replaced the same way, but only for the same Python', async () => {
    const local = (id: string, python = '3.14') => {
      memoryPack(id)
      fs.writeFileSync(join(layout.runtime(id), 'pack.json'), JSON.stringify({ id, kind: 'memory-local', local: { site: 'local/site', model: 'local/model', python }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' }))
    }
    const l: EngineLock = { ...lockWith('e-core'), packs: { 'darwin-arm64': { core: REF('e-core'), memory: null, 'memory-local': REF('e-loc-new') } } }
    const p = { layout, lock: l, platform: PLATFORM }
    local('e-loc-old', '3.13')
    setState({ active: 'e-core' }, { memoryLocal: { active: 'e-loc-old' } })
    expect(await prefetchMemory({ ...p, install })).toBe(false)
    local('e-loc-old')
    expect(await prefetchMemory({ ...p, install })).toBe(true)
    expect(calls).toEqual(['install:memory-local:e-loc-new'])
    local('e-loc-new')
    expect(switchMemoryPack(p)).toBe(true)
    expect(readEngineState(layout).memoryLocal.active).toBe('e-loc-new')
  })

  it('for an app update every newer pack is fetched, one at a time, and nothing is switched', async () => {
    memoryPack('e-mem-old')
    setState({ active: 'e-core-old' }, { memory: { active: 'e-mem-old' } })
    let running = 0
    const slow = async (ref: PackRef, kind: PackKind) => {
      expect(++running).toBe(1)
      await new Promise((r) => setTimeout(r, 5))
      running--
      if (kind === 'core') pack(ref.id)
      else memoryPack(ref.id)
      return install(ref, kind)
    }
    expect(await Promise.all([prefetchForUpdate({ ...o(), install: slow }), prefetchForUpdate({ ...o(), install: slow })])).toEqual([true, false])
    expect(calls).toEqual(['install:core:e-core', 'install:memory:e-mem-new'])
    expect(readEngineState(layout).core.active).toBe('e-core-old')
    expect(active()).toBe('e-mem-old')
    // A failure reaches the caller and does not block the next download.
    setState({ active: 'e-x' })
    fs.rmSync(layout.runtime('e-core'), { recursive: true })
    await expect(prefetchForUpdate({ ...o(), install: async () => Promise.reject(new Error('offline')) })).rejects.toThrow('offline')
    expect(await prefetchForUpdate({ ...o(), install })).toBe(true)
  })

  it('is left alone without Hindsight and over another Hindsight version', async () => {
    setState({ active: 'e-core' })
    expect(await prefetchMemory({ ...o(), install })).toBe(false)
    memoryPack('e-mem-old', '0.8.0')
    memoryPack('e-mem-new')
    setState({ active: 'e-core' }, { memory: { active: 'e-mem-old' } })
    expect(switchMemoryPack(o())).toBe(false)
    expect(await prefetchMemory({ ...o(), install })).toBe(false)
    expect(active()).toBe('e-mem-old')
    expect(calls).toEqual([])
  })

  it.runIf(process.platform === 'darwin' && process.arch === 'arm64')('is switched before the engine starts at launch, never on a manual retry', async () => {
    pack('e-core')
    memoryPack('e-mem-old')
    memoryPack('e-mem-new')
    const signal = new AbortController().signal
    setState({ active: 'e-core' }, { memory: { active: 'e-mem-old' } })
    const { engine } = fakeEngine({ healthy: ['e-core'] })
    const start = engine.start.bind(engine)
    let atStart: string | null = null
    engine.start = async () => {
      atStart = active()
      await start()
    }
    await runEngineUpgrade(engine, { layout, lock: lock(), signal, manual: true })
    expect(active()).toBe('e-mem-old')
    await runEngineUpgrade(engine, { layout, lock: lock(), signal })
    expect(atStart).toBe('e-mem-new')
  })
})
