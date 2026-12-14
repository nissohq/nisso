// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import type { EngineInfo, EngineMode, EngineStatus, Progress } from '../../shared/engine'
import { IPC } from '../../shared/ipc'
import { InboxStore } from '../inbox/store'
import { StateFile } from '../state-file'
import { engineHandlers, type EngineHandlerDeps } from './ipc'
import { builtinLayout, type BuiltinLayout } from './paths'
import { defaultEngineState, readEngineState, writeEngineState } from './state'
import type { EngineLock } from './lock'
import type { Engine, EngineVersion } from './types'
import type { Alone } from './upgrade'
import { isolateHome, tempUserData } from './fixtures'

vi.mock('../i18n', () => ({ tMain: (k: string, o?: Record<string, unknown>) => (o && 'name' in o ? `${k}:${String(o.name)}` : k) }))

const REF = (id: string) => ({ id, url: `https://example.invalid/${id}.tar`, sha256: 'a'.repeat(64), size: 10 })
const LOCK: EngineLock = {
  schema: 1,
  hermes: { tag: 'v0.23.6', commit: 'fe1a921' },
  hindsight: { version: '0.9.1' },
  python: { hermes: '3.14', hindsight: '3.12' },
  external: { tested: { min: '0.23.0', maxExclusive: '0.25.0' } },
  packs: { 'darwin-arm64': { core: REF('e-0.23.6-1'), memory: REF('e-hs-0.9.1-1') } }
}

type FakeEngine = Engine & { set(s: EngineStatus, detail?: string | null, params?: Record<string, string>): void; restarts: number; retries: number }

function fakeEngine(mode: EngineMode, version: EngineVersion = { engine: '0.23.6', hindsight: null }): FakeEngine {
  const ev = new EventEmitter()
  let status: EngineStatus = 'running'
  let detail: string | null = null
  let params: Record<string, string> = {}
  const e: FakeEngine = {
    mode,
    owned: mode === 'builtin',
    home: () => '/x',
    profileDir: () => '/x',
    baseUrl: async () => 'http://127.0.0.1:1',
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:2', bankId: null }),
    status: () => status,
    statusDetail: () => detail,
    statusParams: () => params,
    on: (_ev, cb) => {
      ev.on('status', cb)
      return () => ev.off('status', cb)
    },
    start: vi.fn(async () => undefined),
    stop: async () => undefined,
    restartBackend: async () => {
      e.restarts++
    },
    retry: async () => {
      e.retries++
    },
    version: async () => version,
    cli: async () => ({ code: 0, stdout: '', stderr: '' }),
    restarts: 0,
    retries: 0,
    set(s, d = null, p = {}) {
      status = s
      detail = d
      params = p
      ev.emit('status', s)
    }
  }
  return e
}

let layout: BuiltinLayout
let inbox: InboxStore
beforeEach(() => {
  isolateHome()
  const ud = tempUserData()
  layout = builtinLayout(ud)
  inbox = new InboxStore(new StateFile(join(ud, 'state.json')), () => 1_800_000_000)
})

function setup(engine: Engine, extra: Partial<EngineHandlerDeps> = {}) {
  const order: string[] = []
  const sent: [string, unknown[]][] = []
  const prefs: NonNullable<EngineHandlerDeps['prefs']> = {}
  const deps: EngineHandlerDeps = {
    engine,
    prefs,
    layout,
    lock: LOCK,
    inbox,
    openPath: vi.fn(async () => ''),
    send: (ch, ...a) => void sent.push([ch, a]),
    platform: { platform: 'darwin', arch: 'arm64' },
    install: vi.fn(async (o) => ({ packId: o.ref.id, dir: '/d' })),
    ...extra
  }
  const h = engineHandlers(deps)
  return { h, deps, order, sent, prefs }
}

const codeOf = async (p: unknown): Promise<string | null> => {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}
const flush = () => new Promise((r) => setImmediate(r))

describe('engineHandlers', () => {
  it('degraded upserts one engine item and running removes it', async () => {
    const engine = fakeEngine('builtin')
    const { sent } = setup(engine)
    engine.set('degraded', 'engine.childDegraded', { name: 'serve' })
    engine.set('degraded', 'engine.childDegraded', { name: 'serve' })
    const items = inbox.items().filter((i) => i.kind === 'engine')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      key: 'engine:degraded',
      kind: 'engine',
      title: 'inbox.title.engineDown',
      titleKey: 'inbox.title.engineDown',
      summary: 'errors.engine.childDegraded:serve',
      summaryKey: 'errors.engine.childDegraded',
      summaryParams: { name: 'serve' },
      who: 'engine'
    })
    engine.set('running')
    expect(inbox.items().filter((i) => i.kind === 'engine')).toEqual([])
    await flush()
    expect(sent.filter(([ch]) => ch === IPC.engineInfoChanged).length).toBeGreaterThanOrEqual(3)
  })

  it('engineInfo reports the version, the packs and the memory', async () => {
    const info = async (e: Engine) => (await setup(e).h[IPC.engineInfo]()) as EngineInfo
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    writeEngineState(layout, s)
    const full = await info(fakeEngine('builtin'))
    expect(full).toEqual({
      mode: 'builtin',
      status: 'running',
      detail: null,
      detailParams: {},
      version: { engine: '0.23.6', hindsight: null },
      memoryBackend: 'nisso',
      upgradeFailed: null,
      corePack: { pinned: 'e-0.23.6-1', installed: 'e-0.23.6-1', size: 10 },
      memoryPack: { pinned: 'e-hs-0.9.1-1', installed: null, size: 10 },
      memoryLocalPack: { pinned: null, installed: null, size: null },
      embedder: null, hindsightData: false, localEmbedderOffered: true,
      install: { running: false, error: null }
    })
  })

  it('engineInfo carries the detail params and the memory pref', async () => {
    const e = fakeEngine('builtin')
    e.set('degraded', 'engine.childDegraded', { name: 'serve' })
    const { h } = setup(e, { prefs: { get: () => ({ engine: { memory: 'hindsight' as const } }) } })
    const i = (await h[IPC.engineInfo]()) as EngineInfo
    expect(i.detail).toBe('engine.childDegraded')
    expect(i.detailParams).toEqual({ name: 'serve' })
    expect(i.memoryBackend).toBe('hindsight')
  })

  it('engineNotices reads the app notices and appends the active core pack\'s', async () => {
    const fsm = await import('node:fs')
    const appFile = join(layout.root, '..', 'app-notices.txt')
    // Missing app file: ''.
    expect(await setup(fakeEngine('external'), { noticesFile: appFile }).h[IPC.engineNotices]()).toBe('')
    fsm.writeFileSync(appFile, 'APP NOTICES\n')
    expect(await setup(fakeEngine('external'), { noticesFile: appFile }).h[IPC.engineNotices]()).toBe('APP NOTICES\n')
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    writeEngineState(layout, s)
    // External mode never reads a built-in pack.
    fsm.mkdirSync(layout.runtime('e-0.23.6-1'), { recursive: true })
    fsm.writeFileSync(join(layout.runtime('e-0.23.6-1'), 'THIRD_PARTY_NOTICES'), 'PACK NOTICES\n')
    expect(await setup(fakeEngine('external'), { noticesFile: appFile }).h[IPC.engineNotices]()).toBe('APP NOTICES\n')
    const both = (await setup(fakeEngine('builtin'), { noticesFile: appFile }).h[IPC.engineNotices]()) as string
    expect(both.startsWith('APP NOTICES\n')).toBe(true)
    expect(both).toContain('PACK NOTICES')
  })

  it('engineInfo reports a rolled-back upgrade; engineUpgradeRetry runs the manual retry (built-in only)', async () => {
    const s = defaultEngineState()
    s.core.active = 'e-old'
    s.upgradeFailed = { target: 'e-0.23.6-1', failedAt: 5 }
    writeEngineState(layout, s)
    const retryUpgrade = vi.fn(async () => undefined)
    const { h } = setup(fakeEngine('builtin'), { retryUpgrade })
    expect(((await h[IPC.engineInfo]()) as EngineInfo).upgradeFailed).toBe('e-0.23.6-1')
    await h[IPC.engineUpgradeRetry]()
    expect(retryUpgrade).toHaveBeenCalledTimes(1)
    const x = setup(fakeEngine('external'), { retryUpgrade })
    expect(await codeOf(x.h[IPC.engineUpgradeRetry]())).toBe('engine.notBuiltin')
    expect(((await x.h[IPC.engineInfo]()) as EngineInfo).upgradeFailed).toBeNull()
  })

  it('engineInstall refuses in external mode', async () => {
    const { h, deps } = setup(fakeEngine('external'))
    expect(await codeOf(h[IPC.engineInstall](['core']))).toBe('engine.notBuiltin')
    expect(await codeOf(h[IPC.engineInstall](['memory-local']))).toBe('engine.notBuiltin')
    expect(deps.install).not.toHaveBeenCalled()
  })

  it('engineInstall memory-local: installs the pinned local pack last, with its kind in the progress; info shows it', async () => {
    const kinds: string[] = []
    const install = vi.fn(async (o: { kind: string; ref: { id: string }; onProgress?: (p: Progress) => void }) => {
      kinds.push(o.kind)
      o.onProgress?.({ kind: o.kind as Progress['kind'], phase: 'download', received: 1, total: 10 })
      if (o.kind === 'memory-local') writeEngineState(layout, { ...defaultEngineState(), memoryLocal: { active: o.ref.id } })
      return { packId: o.ref.id, dir: '/d' }
    })
    const lock = { ...LOCK, packs: { 'darwin-arm64': { ...LOCK.packs['darwin-arm64']!, 'memory-local': REF('e-ml-1') } } }
    const { h, sent } = setup(fakeEngine('builtin'), { install: install as never, lock })
    await h[IPC.engineInstall](['memory-local', 'bogus', 'core'])
    expect(kinds).toEqual(['core', 'memory-local'])
    expect(sent.filter(([ch]) => ch === IPC.engineProgress).map(([, a]) => (a[0] as Progress).kind)).toEqual(['core', 'memory-local'])
    expect(install.mock.calls[1][0]).toMatchObject({ ref: REF('e-ml-1') })
    const i = (await h[IPC.engineInfo]()) as EngineInfo
    expect(i.memoryLocalPack).toEqual({ pinned: 'e-ml-1', installed: 'e-ml-1', size: 10 })
  })

  it('a new core over the one in use is installed when nothing is in its way; the first one at once', async () => {
    const alone = vi.fn((fn: () => Promise<unknown>) => fn())
    const { h, deps } = setup(fakeEngine('builtin'), { alone: alone as Alone })
    await h[IPC.engineInstall](['core'])
    expect(alone).not.toHaveBeenCalled()
    writeEngineState(layout, { ...defaultEngineState(), core: { ...defaultEngineState().core, active: 'e-old' } })
    await h[IPC.engineInstall](['core'])
    expect(alone).toHaveBeenCalledTimes(1)
    expect(deps.install).toHaveBeenCalledTimes(2)
  })

  it('engineInstall memory-local without a pinned pack fails with engine.noPack', async () => {
    const { h } = setup(fakeEngine('builtin'))
    expect(await codeOf(h[IPC.engineInstall](['memory-local']))).toBe('engine.noPack')
  })

  it('engineInstall installs core then memory and forwards progress', async () => {
    const kinds: string[] = []
    const install = vi.fn(async (o: { kind: string; ref: { id: string }; onProgress?: (p: Progress) => void }) => {
      kinds.push(o.kind)
      o.onProgress?.({ kind: o.kind as Progress['kind'], phase: 'download', received: 1, total: 10 })
      return { packId: o.ref.id, dir: '/d' }
    })
    const engine = fakeEngine('builtin')
    engine.set('missing')
    const { h, sent } = setup(engine, { install: install as never })
    await h[IPC.engineInstall](['memory', 'core'])
    expect(kinds).toEqual(['core', 'memory'])
    expect(sent.filter(([ch]) => ch === IPC.engineProgress).map(([, a]) => (a[0] as Progress).kind)).toEqual(['core', 'memory'])
    expect(install.mock.calls[0][0]).toMatchObject({ layout, ref: LOCK.packs['darwin-arm64']!.core })
    // A missing engine starts once its core is in place.
    expect(engine.start).toHaveBeenCalled()
  })

  it('a failed install is reported in engineInfo.install.error and cleared by the next attempt', async () => {
    let fail = true
    let release: () => void = () => undefined
    const install = vi.fn(async (o: { ref: { id: string } }) => {
      if (fail) {
        const { LocalizedError } = await import('../../shared/i18n/errors')
        throw new LocalizedError('engine.packChecksum')
      }
      await new Promise<void>((r) => (release = r))
      return { packId: o.ref.id, dir: '/d' }
    })
    const { h } = setup(fakeEngine('builtin'), { install: install as never })
    expect(await codeOf(h[IPC.engineInstall](['core']))).toBe('engine.packChecksum')
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install).toEqual({ running: false, error: 'engine.packChecksum' })
    fail = false
    const again = h[IPC.engineInstall](['core']) as Promise<void>
    await flush()
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install).toEqual({ running: true, error: null })
    release()
    await again
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install).toEqual({ running: false, error: null })
  })

  it('a second engineInstall while one runs joins the running one', async () => {
    let release: () => void = () => undefined
    const install = vi.fn(async (o: { ref: { id: string } }) => {
      await new Promise<void>((r) => (release = r))
      return { packId: o.ref.id, dir: '/d' }
    })
    const { h } = setup(fakeEngine('builtin'), { install: install as never })
    const a = h[IPC.engineInstall](['core']) as Promise<void>
    const b = h[IPC.engineInstall](['core']) as Promise<void>
    await flush()
    release()
    await Promise.all([a, b])
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('review C: a second engineInstall asking for more kinds is queued behind the running one, not dropped', async () => {
    const releases: (() => void)[] = []
    const kinds: string[] = []
    const install = vi.fn(async (o: { kind: string; ref: { id: string } }) => {
      kinds.push(o.kind)
      await new Promise<void>((r) => releases.push(r))
      return { packId: o.ref.id, dir: '/d' }
    })
    const lock = { ...LOCK, packs: { 'darwin-arm64': { ...LOCK.packs['darwin-arm64']!, 'memory-local': REF('e-ml-1') } } }
    const { h } = setup(fakeEngine('builtin'), { install: install as never, lock })
    const a = h[IPC.engineInstall](['core', 'memory']) as Promise<void>
    const b = h[IPC.engineInstall](['memory-local', 'core']) as Promise<void>
    expect(b).not.toBe(a)
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(releases.length).toBe(i + 1))
      releases[i]()
    }
    await Promise.all([a, b])
    expect(kinds).toEqual(['core', 'memory', 'memory-local'])
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install.running).toBe(false)
  })

  it('review C: a cancel also drops the installs queued behind the running one', async () => {
    const install = vi.fn(async (o: { kind: string; ref: { id: string }; signal?: AbortSignal }) => {
      await new Promise<void>((_r, rej) => o.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
      return { packId: o.ref.id, dir: '/d' }
    })
    const lock = { ...LOCK, packs: { 'darwin-arm64': { ...LOCK.packs['darwin-arm64']!, 'memory-local': REF('e-ml-1') } } }
    const { h } = setup(fakeEngine('builtin'), { install: install as never, lock })
    const a = h[IPC.engineInstall](['core']) as Promise<void>
    const b = h[IPC.engineInstall](['memory-local']) as Promise<void>
    await flush()
    await h[IPC.engineInstallCancel]()
    await expect(a).rejects.toThrow('aborted')
    expect(await codeOf(b)).toBe('engine.downloadFailed')
    expect(install).toHaveBeenCalledTimes(1)
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install).toEqual({ running: false, error: null })
  })

  it('an unverified gateway is not an engine-down item, and clears one', async () => {
    const engine = fakeEngine('builtin')
    setup(engine)
    engine.set('degraded', 'engine.childDegraded', { name: 'serve' })
    expect(inbox.items().filter((i) => i.kind === 'engine')).toHaveLength(1)
    engine.set('degraded', 'engine.gatewayUnverified')
    expect(inbox.items().filter((i) => i.kind === 'engine')).toEqual([])
    engine.set('running')
    engine.set('degraded', 'engine.gatewayUnverified')
    expect(inbox.items()).toEqual([])
  })

  it('engineInstallCancel aborts the running install', async () => {
    let seen: AbortSignal | undefined
    const install = vi.fn(
      (o: { signal?: AbortSignal }) =>
        new Promise((_r, reject) => {
          seen = o.signal
          o.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    )
    const { h } = setup(fakeEngine('builtin'), { install: install as never })
    const p = h[IPC.engineInstall](['core']) as Promise<void>
    await flush()
    expect(seen?.aborted).toBe(false)
    await h[IPC.engineInstallCancel]()
    expect(seen?.aborted).toBe(true)
    await expect(p).rejects.toThrow()
    expect(((await h[IPC.engineInfo]()) as EngineInfo).install.running).toBe(false)
    await h[IPC.engineInstallCancel]() // nothing running: a no-op
  })

  it('engineRestart and engineRetry use the engine; engineOpenLogs opens the log folder (built-in only)', async () => {
    const b = fakeEngine('builtin')
    const { h, deps } = setup(b)
    await h[IPC.engineRestart]()
    await h[IPC.engineRetry]()
    await h[IPC.engineOpenLogs]()
    expect([b.restarts, b.retries]).toEqual([1, 1])
    expect(deps.openPath).toHaveBeenCalledWith(layout.logs)
    const ext = fakeEngine('external')
    const afterRestart = vi.fn()
    const x = setup(ext, { afterRestart })
    await x.h[IPC.engineRestart]()
    expect(ext.restarts).toBe(1)
    expect(afterRestart).toHaveBeenCalled()
    expect(await codeOf(x.h[IPC.engineOpenLogs]())).toBe('engine.notBuiltin')
    expect(await codeOf(x.h[IPC.engineRetry]())).toBe('engine.notBuiltin')
  })
})

describe('Settings › Engine › Memory (Task 26)', () => {
  const memPrefs = (memory: 'nisso' | 'hindsight' | 'none') => {
    const p = { memory, setEngineMode: vi.fn(), setEngineMemory: vi.fn((b: 'nisso' | 'hindsight' | 'none') => void (p.memory = b)), get: () => ({ engine: { memory: p.memory } }) }
    return p
  }
  const touch = (f: string, text = 'x') => {
    fs.mkdirSync(join(f, '..'), { recursive: true })
    fs.writeFileSync(f, text)
  }

  it('switch to hindsight installs the memory pack, then saves the choice and restarts the engine', async () => {
    const order: string[] = []
    const engine = fakeEngine('builtin')
    engine.stop = vi.fn(async () => void order.push('stop'))
    engine.start = vi.fn(async () => void order.push('start'))
    const prefs = memPrefs('nisso')
    prefs.setEngineMemory.mockImplementation((b) => {
      order.push(`set:${b}`)
      prefs.memory = b
    })
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    writeEngineState(layout, s)
    const install = vi.fn(async (o: { kind: string; ref: { id: string } }) => {
      order.push(`install:${o.kind}`)
      return { packId: o.ref.id, dir: '/d' }
    })
    const { h } = setup(engine, { prefs, install: install as never })
    await h[IPC.engineSetMemory]('hindsight')
    expect(order).toEqual(['install:memory', 'set:hindsight', 'stop', 'start'])
  })

  it('review I3: a switch to Hindsight writes its LLM from the main provider and key, also after Delete Hindsight data', async () => {
    const engine = fakeEngine('builtin')
    const prefs = memPrefs('nisso')
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    s.memory.active = 'e-mem'
    writeEngineState(layout, s)
    touch(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n  default: claude-main\n')
    touch(join(layout.home, '.env'), 'OPENAI_API_KEY=other\nANTHROPIC_API_KEY="sk-ant-123"\n')
    const { h } = setup(engine, { prefs })
    await h[IPC.engineSetMemory]('hindsight')
    const { readHindsightEnv } = await import('./builtin-config')
    const { cheapestModel } = await import('./cheap-models')
    expect(readHindsightEnv(layout)).toEqual({ HINDSIGHT_API_LLM_PROVIDER: 'anthropic', HINDSIGHT_API_LLM_MODEL: cheapestModel('anthropic'), HINDSIGHT_API_LLM_API_KEY: 'sk-ant-123' })
    expect(fs.statSync(layout.hindsightEnv).mode & 0o777).toBe(0o600)
    // Away, delete the data (hindsight.env goes too), back again: rewritten.
    await h[IPC.engineSetMemory]('nisso')
    writeEngineState(layout, { ...readEngineState(layout), memory: { active: null } })
    await h[IPC.engineDeleteHindsightData]()
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
    writeEngineState(layout, { ...readEngineState(layout), memory: { active: 'e-mem' } })
    await h[IPC.engineSetMemory]('hindsight')
    expect(readHindsightEnv(layout).HINDSIGHT_API_LLM_API_KEY).toBe('sk-ant-123')
  })

  it('LLM bridge core: a switch to Hindsight never writes the key, and a key file an older core left is removed', async () => {
    const prefs = memPrefs('nisso')
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-2'
    s.memory.active = 'e-mem'
    writeEngineState(layout, s)
    touch(join(layout.runtime('e-0.23.6-2'), 'pack.json'), JSON.stringify({
      id: 'e-0.23.6-2', kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'hermes/bin/hermes', python: 'hermes/venv/bin/python3' },
      plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory', llmBridge: true }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
    }))
    touch(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n  default: claude-main\n')
    touch(join(layout.home, '.env'), 'ANTHROPIC_API_KEY="sk-ant-123"\n')
    touch(layout.hindsightEnv, 'HINDSIGHT_API_LLM_PROVIDER=anthropic\nHINDSIGHT_API_LLM_MODEL=m\nHINDSIGHT_API_LLM_API_KEY=sk-ant-123\n')
    const { h } = setup(fakeEngine('builtin'), { prefs })
    await h[IPC.engineSetMemory]('hindsight')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
    // The bridge's own settings (written at the engine start) are kept.
    const { writeHindsightBridgeEnv, readHindsightEnv } = await import('./builtin-config')
    writeHindsightBridgeEnv(layout, { port: 51004, token: 'c'.repeat(64) })
    await h[IPC.engineSetMemory]('nisso')
    await h[IPC.engineSetMemory]('hindsight')
    expect(readHindsightEnv(layout).HINDSIGHT_API_LLM_API_KEY).toBe('c'.repeat(64))
  })

  it('review I3: no keyed main provider (OAuth or local): hindsight.env is left alone', async () => {
    const prefs = memPrefs('nisso')
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    s.memory.active = 'e-mem'
    writeEngineState(layout, s)
    touch(join(layout.home, 'config.yaml'), 'model:\n  provider: openai-codex\n  default: gpt-x\n')
    const { h } = setup(fakeEngine('builtin'), { prefs })
    await h[IPC.engineSetMemory]('hindsight')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('review I4: a memory-local install restarts a running engine in nisso mode (not in Hindsight mode)', async () => {
    for (const [mode, restarts] of [['nisso', 1], ['hindsight', 0]] as const) {
      const engine = fakeEngine('builtin')
      engine.status = () => 'running'
      engine.stop = vi.fn(async () => undefined)
      engine.start = vi.fn(async () => undefined)
      const s = defaultEngineState()
      s.core.active = 'e-0.23.6-1'
      writeEngineState(layout, s)
      const install = vi.fn(async (o: { ref: { id: string } }) => ({ packId: o.ref.id, dir: '/d' }))
      const lock: EngineLock = { ...LOCK, packs: { 'darwin-arm64': { core: REF('e-0.23.6-1'), memory: REF('e-hs-0.9.1-1'), 'memory-local': REF('e-local-1') } } }
      const { h } = setup(engine, { prefs: memPrefs(mode), install: install as never, lock })
      await h[IPC.engineInstall](['memory-local'])
      expect(engine.stop, mode).toHaveBeenCalledTimes(restarts)
      expect(engine.start, mode).toHaveBeenCalledTimes(restarts)
    }
  })

  it('review I4: a running chat turn or gateway turn defers the restart after a memory-local install', async () => {
    vi.useFakeTimers()
    try {
      const engine = fakeEngine('builtin')
      engine.status = () => 'running'
      engine.stop = vi.fn(async () => undefined)
      engine.start = vi.fn(async () => undefined)
      const s = defaultEngineState()
      s.core.active = 'e-0.23.6-1'
      writeEngineState(layout, s)
      const lock: EngineLock = { ...LOCK, packs: { 'darwin-arm64': { core: REF('e-0.23.6-1'), memory: REF('e-hs-0.9.1-1'), 'memory-local': REF('e-local-1') } } }
      let chat = true
      touch(join(layout.home, 'gateway_state.json'), JSON.stringify({ active_agents: 1 }))
      const { h } = setup(engine, { prefs: memPrefs('nisso'), lock, chatBusy: () => chat })
      await h[IPC.engineInstall](['memory-local'])
      await vi.advanceTimersByTimeAsync(20_000)
      expect(engine.stop).not.toHaveBeenCalled()
      chat = false
      await vi.advanceTimersByTimeAsync(20_000)
      expect(engine.stop).not.toHaveBeenCalled() // the gateway still runs a turn
      touch(join(layout.home, 'gateway_state.json'), JSON.stringify({ active_agents: 0 }))
      await vi.advanceTimersByTimeAsync(6_000)
      expect(engine.stop).toHaveBeenCalledTimes(1)
      expect(engine.start).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed Hindsight install keeps the old choice', async () => {
    const prefs = memPrefs('nisso')
    const install = vi.fn(async () => {
      const { LocalizedError } = await import('../../shared/i18n/errors')
      throw new LocalizedError('engine.downloadFailed')
    })
    const { h } = setup(fakeEngine('builtin'), { prefs, install: install as never })
    expect(await codeOf(h[IPC.engineSetMemory]('hindsight'))).toBe('engine.downloadFailed')
    expect(prefs.setEngineMemory).not.toHaveBeenCalled()
  })

  it('switch away keeps the Hindsight data; no auto-migration touches either store', async () => {
    const engine = fakeEngine('builtin')
    engine.stop = vi.fn(async () => undefined)
    const prefs = memPrefs('hindsight')
    touch(join(layout.hindsightPg0, 'data', 'PG_VERSION'), '17')
    const db = join(layout.home, 'nisso_memory', 'memory.db')
    touch(db, 'sqlite-bytes')
    const before = { pg: fs.readFileSync(join(layout.hindsightPg0, 'data', 'PG_VERSION'), 'utf8'), db: fs.readFileSync(db) }
    const { h } = setup(engine, { prefs })
    await h[IPC.engineSetMemory]('nisso')
    expect(prefs.memory).toBe('nisso')
    expect(engine.stop).toHaveBeenCalled()
    expect(fs.readFileSync(join(layout.hindsightPg0, 'data', 'PG_VERSION'), 'utf8')).toBe(before.pg)
    expect(fs.readFileSync(db)).toEqual(before.db)
    expect(((await h[IPC.engineInfo]()) as EngineInfo).hindsightData).toBe(true)
  })

  it('review minor: delete is refused while the engine postgres runs', async () => {
    touch(join(layout.hindsightPg0, 'data', 'PG_VERSION'), '17')
    const { h } = setup(fakeEngine('builtin'), { prefs: memPrefs('nisso'), pgRunning: () => true })
    expect(await codeOf(h[IPC.engineDeleteHindsightData]())).toBe('engine.hindsightPgRunning')
    expect(fs.existsSync(join(layout.hindsightPg0, 'data', 'PG_VERSION'))).toBe(true)
  })

  it('delete is refused while Hindsight is the backend', async () => {
    const { h } = setup(fakeEngine('builtin'), { prefs: memPrefs('hindsight') })
    touch(join(layout.hindsightPg0, 'x'))
    expect(await codeOf(h[IPC.engineDeleteHindsightData]())).toBe('engine.hindsightActive')
    expect(fs.existsSync(join(layout.hindsightPg0, 'x'))).toBe(true)
  })

  it('delete removes only engine-owned Hindsight paths and the memory pack', async () => {
    const { snapshotTree } = await import('./fixtures')
    const s = defaultEngineState()
    s.core.active = 'e-0.23.6-1'
    s.memory.active = 'e-hs-0.9.1-1'
    writeEngineState(layout, s)
    touch(join(layout.hindsightPg0, 'data', 'f'))
    touch(join(layout.hindsightHome, 'f'))
    touch(layout.hindsightEnv)
    touch(join(layout.runtime('e-hs-0.9.1-1'), 'pack.json'))
    touch(join(layout.runtime('e-0.23.6-1'), 'pack.json'))
    touch(join(layout.home, 'nisso_memory', 'memory.db'))
    const outside = join(layout.root, '..')
    const snap = () => Object.fromEntries(Object.entries(snapshotTree(outside)).filter(([k]) => !join(outside, k).startsWith(layout.root)))
    const before = snap()
    const { h } = setup(fakeEngine('builtin'), { prefs: memPrefs('nisso') })
    await h[IPC.engineDeleteHindsightData]()
    for (const p of [layout.hindsightPg0, layout.hindsightHome, layout.hindsightEnv, layout.runtime('e-hs-0.9.1-1')]) expect(fs.existsSync(p)).toBe(false)
    expect(fs.existsSync(join(layout.runtime('e-0.23.6-1'), 'pack.json'))).toBe(true)
    expect(fs.existsSync(join(layout.home, 'nisso_memory', 'memory.db'))).toBe(true)
    expect(snap()).toEqual(before)
    const i = (await h[IPC.engineInfo]()) as EngineInfo
    expect(i.memoryPack.installed).toBeNull()
    expect(i.hindsightData).toBe(false)
  })

  it('external mode: no switch and no delete', async () => {
    const { h } = setup(fakeEngine('external'), { prefs: memPrefs('nisso') })
    expect(await codeOf(h[IPC.engineSetMemory]('hindsight'))).toBe('engine.notBuiltin')
    expect(await codeOf(h[IPC.engineDeleteHindsightData]())).toBe('engine.notBuiltin')
    const i = (await h[IPC.engineInfo]()) as EngineInfo
    expect(i.hindsightData).toBe(false)
    expect(i.localEmbedderOffered).toBe(false)
  })

  it('localEmbedderOffered in builtin nisso mode, whatever the provider or keys; embedder comes from the view', async () => {
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'model:\n  provider: openai\n')
    fs.writeFileSync(join(layout.home, '.env'), 'OPENAI_API_KEY=sk-1\n')
    const { h } = setup(fakeEngine('builtin'), { prefs: memPrefs('nisso'), embedderInfo: () => ({ identity: 'none', pending: 3 }) })
    const i = (await h[IPC.engineInfo]()) as EngineInfo
    expect(i.localEmbedderOffered).toBe(true)
    expect(i.embedder).toEqual({ identity: 'none', pending: 3 })
    const hs = setup(fakeEngine('builtin'), { prefs: memPrefs('hindsight') })
    expect(((await hs.h[IPC.engineInfo]()) as EngineInfo).localEmbedderOffered).toBe(false)
  })
})
