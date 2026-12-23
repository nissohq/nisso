// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { builtinLayout, type BuiltinLayout } from './paths'
import { readEngineState, writeEngineState, defaultEngineState } from './state'
import { createBuiltinEngine, SERVE_TOKEN_ENV } from './builtin'
import type { MemoryBackend } from '../../shared/engine'
import { fakeKill, fakeSpawn, isolateHome, snapshotTree, tempUserData, type FakeChild } from './fixtures'
import { everLentIn } from '../sharing/store'

const CORE = 'e-0.23.6-1'
const MEM = 'e-hs-0.5.0-1'
const LOCAL = 'e-ml-1'

let layout: BuiltinLayout
beforeEach(() => {
  isolateHome()
  // An inherited HERMES_HOME must never reach a built-in child.
  process.env.HERMES_HOME = '/somewhere/else/.hermes'
  layout = builtinLayout(tempUserData())
})
afterEach(() => {
  vi.useRealTimers()
})

function writePack(id: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  const dir = layout.runtime(id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify(manifest))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(join(dir, rel, '..'), { recursive: true })
    fs.writeFileSync(join(dir, rel), text, { mode: 0o755 })
  }
}

function corePack(o: { isolated?: boolean; hindsightPlugin?: boolean; noNissoPlugin?: boolean; bridge?: boolean } = {}): void {
  writePack(
    CORE,
    {
      id: CORE,
      kind: 'core',
      hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'bin/hermes', ...(o.bridge ? { python: 'venv/bin/python3' } : {}) },
      ...(o.noNissoPlugin
        ? {}
        : { plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory', ...(o.hindsightPlugin ? { hindsight: 'hermes/hermes-agent/plugins/memory/hindsight' } : {}), ...(o.bridge ? { llmBridge: true } : {}) } }),
      audit: { gatewayFleetIsolated: o.isolated ?? true },
      updateMechanism: 'external'
    },
    { 'bin/hermes': '#!/bin/sh\necho "hermes $*"\n' }
  )
}

/** The command the pack builder writes for hindsight-api 0.9.1 (scripts/engine/build-pack.sh, onnx variant): no
 * data-dir flag, `--host 127.0.0.1` already given. */
const HS_RUNPY =
  'import os, runpy; os.environ.setdefault("HINDSIGHT_API_EMBEDDINGS_PROVIDER", "onnx"); os.environ.setdefault("HINDSIGHT_API_RERANKER_PROVIDER", "flashrank"); runpy.run_module("hindsight_api.main", run_name="__main__", alter_sys=True)'

function memoryPack(o: { models?: boolean } = {}): void {
  writePack(MEM, {
    id: MEM,
    kind: 'memory',
    hindsight: {
      version: '0.9.1',
      python: 'python/bin/python3',
      cmd: ['{python}', '-c', HS_RUNPY, '--host', '127.0.0.1', '--port', '{port}'],
      health: '/health',
      ...(o.models ? { models: { hfHubCache: 'hindsight/models/hf-hub', flashrankCache: 'hindsight/models/flashrank', tiktokenCache: 'hindsight/models/tiktoken' } } : {})
    },
    audit: { gatewayFleetIsolated: false },
    updateMechanism: 'external'
  })
}

function activate(o: { core?: boolean; memory?: boolean } = {}): void {
  const s = defaultEngineState()
  if (o.core !== false) s.core.active = CORE
  if (o.memory) s.memory.active = MEM
  writeEngineState(layout, s)
}

/** 51001, 51002, … ; honours a preferred port. */
function ports() {
  let next = 51001
  const calls: (number | null)[] = []
  const pick = async (preferred: number | null) => {
    calls.push(preferred)
    return preferred ?? next++
  }
  return { pick, calls }
}

/** Health is OK for a URL whose port a live fake child was given. */
function healthFetch(children: FakeChild[]) {
  const urls: string[] = []
  const f = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    const port = new URL(url).port
    const up = children.some((c) => !c.exited && c.call.args.includes(port))
    if (!up) throw new Error('ECONNREFUSED')
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  return { fetch: f, urls }
}

function memStore() {
  let saved: string | null = null
  return { load: () => saved, save: (t: string) => void (saved = t) }
}

function setup(o: { backend?: MemoryBackend; exitOnKill?: boolean; extra?: Partial<Parameters<typeof createBuiltinEngine>[0]> } = {}) {
  const sp = fakeSpawn()
  const k = fakeKill(o.exitOnKill === false ? {} : { children: sp.children, exitOn: ['SIGTERM', 'SIGKILL'] })
  const pp = ports()
  const hf = healthFetch(sp.children)
  const engine = createBuiltinEngine({
    layout,
    memoryBackend: () => o.backend ?? 'hindsight',
    spawn: sp.spawn,
    kill: k.kill,
    fetch: hf.fetch,
    pickPort: pp.pick,
    tokenStore: memStore(),
    procs: { commandOf: () => null, alive: () => false, sleep: async () => undefined },
    portInUse: async () => false,
    ...o.extra
  })
  const nameOf = (c: FakeChild) =>
    c.call.args.includes('bridge') ? 'llm-bridge' : c.call.args.includes('gateway') ? 'gateway' : c.call.args.includes('serve') ? 'serve' : 'hindsight'
  return { engine, sp, k, pp, hf, nameOf }
}

async function run<T>(p: Promise<T>, stepMs = 250, maxMs = 120_000): Promise<T> {
  let done = false
  let value: T
  let error: unknown = null
  p.then((v) => ((done = true), (value = v))).catch((e) => ((done = true), (error = e)))
  for (let t = 0; t < maxMs && !done; t += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
  if (!done) throw new Error('did not settle')
  if (error) throw error
  return value!
}

describe('createBuiltinEngine', () => {
  it('missing core pack gives status missing and spawns nothing', async () => {
    const { engine, sp } = setup()
    await engine.start()
    expect(engine.status()).toBe('missing')
    expect(sp.calls).toEqual([])
    expect(engine.mode).toBe('builtin')
    expect(engine.owned).toBe(true)
    expect(engine.home()).toBe(layout.home)
  })

  it('an invalid active pack.json also gives missing', async () => {
    activate()
    writePack(CORE, { id: CORE, kind: 'core' })
    const { engine, sp } = setup()
    await engine.start()
    expect(engine.status()).toBe('missing')
    expect(sp.calls).toEqual([])
  })

  it('start({ gateway: false }) (a move trial) runs hindsight and serve but never the gateway, and counts as running', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup()
    await run(engine.start({ gateway: false }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sp.children.map(nameOf)).toEqual(['hindsight', 'serve'])
    expect(engine.statusDetail()).not.toBe('engine.gatewayUnverified')
    await run(engine.stop())
    await run(engine.start())
    expect(sp.children.map(nameOf)).toContain('gateway')
  })

  it('Hindsight gets pg0 on an engine-picked port, persisted and reused', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    const pgPort = readEngineState(layout).ports.postgres
    expect(pgPort).toBeGreaterThan(0)
    expect(sp.calls[0].env.HINDSIGHT_API_DATABASE_URL).toBe(`pg0://hindsight:${pgPort}`)
    await run(engine.stop())
    await run(engine.start())
    expect(readEngineState(layout).ports.postgres).toBe(pgPort)
  })

  it('a persisted postgres port something else answers on is replaced, never connected to', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    const s = defaultEngineState()
    s.core.active = CORE
    s.memory.active = MEM
    s.ports.postgres = 5432
    writeEngineState(layout, s)
    const { engine, sp } = setup({ extra: { portInUse: async (p: number) => p === 5432 } })
    await run(engine.start())
    const pgPort = readEngineState(layout).ports.postgres
    expect(pgPort).not.toBe(5432)
    expect(sp.calls[0].env.HINDSIGHT_API_DATABASE_URL).toBe(`pg0://hindsight:${pgPort}`)
  })

  it('stop: after Hindsight exits, the engine pg0 postgres gets a fast shutdown (pid from its own postmaster.pid)', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const dataDir = join(layout.hindsightPg0, 'instances', 'hindsight', 'data')
    const pgKills: [number, string][] = []
    let pgAlive = false
    const { engine, sp, nameOf } = setup({
      extra: {
        killPid: (pid: number, sig: NodeJS.Signals) => {
          pgKills.push([pid, sig])
          if (sig === 'SIGINT') {
            pgAlive = false
            fs.rmSync(join(dataDir, 'postmaster.pid'), { force: true })
          }
        },
        procs: { commandOf: (pid: number) => (pid === 7777 ? `/e/pg0/installation/18.7.0/bin/postgres -D ${dataDir} -p 51900` : null), alive: (pid: number) => pid === 7777 && pgAlive, sleep: async () => undefined }
      }
    })
    await run(engine.start())
    expect(sp.children.map(nameOf)).toContain('hindsight')
    // Hindsight's pg0 daemonised postgres outside the group: it writes postmaster.pid in the engine data dir.
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(join(dataDir, 'postmaster.pid'), `7777\n${dataDir}\n`)
    pgAlive = true
    await run(engine.stop())
    expect(pgKills).toEqual([[7777, 'SIGINT']])
    expect(fs.existsSync(join(dataDir, 'postmaster.pid'))).toBe(false)
  })

  it('start: a leftover engine postgres from a crashed run is stopped before Hindsight starts; a foreign pid is not', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const dataDir = join(layout.hindsightPg0, 'instances', 'hindsight', 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(join(dataDir, 'postmaster.pid'), `7777\n${dataDir}\n`)
    const order: string[] = []
    const { engine, sp, nameOf } = setup({
      extra: {
        killPid: (pid: number, sig: NodeJS.Signals) => {
          order.push(`kill ${pid} ${sig}`)
          if (sig === 'SIGINT') fs.rmSync(join(dataDir, 'postmaster.pid'), { force: true })
        },
        procs: { commandOf: () => `/e/pg0/bin/postgres -D ${dataDir} -p 51900`, alive: (pid: number) => pid === 7777, sleep: async () => undefined }
      }
    })
    const spawnBefore = sp.calls.length
    await run(engine.start())
    expect(order).toEqual(['kill 7777 SIGINT'])
    expect(sp.calls.length).toBeGreaterThan(spawnBefore)
    expect(sp.children.map(nameOf)[0]).toBe('hindsight')
    await run(engine.stop())

    // A pid file naming somebody else's process: left alone.
    fs.writeFileSync(join(dataDir, 'postmaster.pid'), `8888\n${dataDir}\n`)
    const kills: string[] = []
    const b = setup({ extra: { killPid: (pid: number, sig: NodeJS.Signals) => void kills.push(`${pid} ${sig}`), procs: { commandOf: () => '/usr/bin/vim', alive: () => true, sleep: async () => undefined } } })
    await run(b.engine.start())
    await run(b.engine.stop())
    expect(kills).toEqual([])
  })

  it('a memory pack with bundled models: Hindsight reads them from the pack, offline', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack({ models: true })
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    const hs = sp.calls[0]
    expect(hs.env.HF_HUB_CACHE).toBe(join(layout.runtime(MEM), 'hindsight/models/hf-hub'))
    expect(hs.env.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR).toBe(join(layout.runtime(MEM), 'hindsight/models/flashrank'))
    expect(hs.env.TIKTOKEN_CACHE_DIR).toBe(join(layout.runtime(MEM), 'hindsight/models/tiktoken'))
    expect(hs.env.HF_HUB_OFFLINE).toBe('1')
    expect(hs.env.TRANSFORMERS_OFFLINE).toBe('1')
    expect(hs.env.HF_HOME).toBe(join(layout.hindsightHome, '.cache', 'huggingface'))
  })

  it('a memory pack without bundled models is not forced offline', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    const hs = sp.calls[0]
    expect(hs.env.HF_HUB_OFFLINE).toBeUndefined()
    expect(hs.env.HF_HUB_CACHE).toBeUndefined()
    expect(hs.env.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR).toBe(join(layout.hindsightHome, '.cache', 'flashrank'))
  })

  it('a gateway that a worker started is stopped before ours starts, and again after a stop; another process is not', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const kills: string[] = []
    let cmd = `${layout.runtime('e-old')}/hermes/python/bin/python3 -m hermes_cli.main --profile default gateway run --quiet --idle-exit`
    let up = true
    const { engine, sp, nameOf } = setup({
      extra: {
        killPid: (pid: number, sig: NodeJS.Signals) => {
          kills.push(`${pid} ${sig} ${sp.children.map(nameOf).join()}`)
          up = false
        },
        procs: { commandOf: () => cmd, alive: (pid: number) => pid === 7777 && up, sleep: async () => undefined }
      }
    })
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'gateway.pid'), JSON.stringify({ pid: 7777 }))
    await run(engine.start())
    expect(kills).toEqual(['7777 SIGTERM '])
    up = true
    await run(engine.stop())
    expect(kills).toHaveLength(2)
    up = true
    cmd = '/Users/x/.hermes/venv/bin/python3 -m hermes_cli.main gateway run'
    await run(engine.start())
    expect(kills).toHaveLength(2)
  })

  it('a gateway that took the home while ours was down is stopped before ours starts again', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const order: string[] = []
    let up = false
    const { engine, sp, nameOf } = setup({
      extra: {
        killPid: (pid: number, sig: NodeJS.Signals) => {
          order.push(`${pid} ${sig} after ${sp.children.map(nameOf).join()}`)
          up = false
        },
        procs: { commandOf: () => `${layout.runtime(CORE)}/python3 -m hermes_cli.main gateway run --quiet`, alive: (pid: number) => pid === 7777 && up, sleep: async () => undefined }
      }
    })
    await run(engine.start())
    fs.writeFileSync(join(layout.home, 'gateway.pid'), JSON.stringify({ pid: 7777 }))
    up = true
    sp.children.find((c) => nameOf(c) === 'gateway')!.emit('exit', 75, null)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(order).toEqual(['7777 SIGTERM after serve,gateway'])
    expect(sp.children.map(nameOf)).toEqual(['serve', 'gateway', 'gateway'])
  })

  it('starts hindsight, then serve, then gateway with the isolated env', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup()
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['hindsight', 'serve', 'gateway'])
    const [hs, serve, gw] = sp.calls
    const entry = join(layout.runtime(CORE), 'bin/hermes')
    expect([serve.cmd, ...serve.args]).toEqual([entry, 'serve', '--host', '127.0.0.1', '--port', '51001', '--skip-build'])
    expect([gw.cmd, ...gw.args]).toEqual([entry, 'gateway', 'run', '--external-supervisor'])
    for (const c of [serve, gw]) {
      expect(c.env.HERMES_HOME).toBe(layout.home)
      expect(c.detached).toBe(true)
    }
    expect(hs.env.HOME).toBe(layout.hindsightHome)
    expect(hs.env.HERMES_HOME).toBeUndefined()
    // Task 15 audit: the pg0 CLI keeps its instance state under PG0_HOME (pg0-embedded 0.18.1 README.md:88-93, exercised in
    // tests/test_runtime_paths.py:77-87; the Python wrapper only locates the binary), and Hindsight walks up from its cwd
    // for a .env (hindsight_api/config.py:25-41): an empty one in its cwd stops the walk before the user's home.
    expect(hs.env.PG0_HOME).toBe(layout.hindsightPg0)
    expect(hs.cwd).toBe(layout.hindsightHome)
    expect(fs.readFileSync(join(layout.hindsightHome, '.env'), 'utf8')).toBe('')
    for (const c of [serve, gw]) expect(c.env.HERMES_GATEWAY_LOCK_DIR).toBe(join(layout.root, 'gateway-locks'))
    // Fix wave I1: never Claude Code's login. Off in the config before serve starts, and its file dir is an empty engine dir.
    expect(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')).toContain('adopt_external_logins: false')
    for (const c of [serve, gw]) expect(c.env.CLAUDE_CONFIG_DIR).toBe(layout.claudeConfigDir)
    expect(fs.readdirSync(layout.claudeConfigDir)).toEqual([])
    for (const c of [serve, gw]) expect(c.env.HERMES_MANAGED_DIR).toBe(layout.managedDir)
    expect(fs.readFileSync(join(layout.managedDir, 'config.yaml'), 'utf8')).toContain('adopt_external_logins: false')
    expect(hs.cmd).toBe(join(layout.runtime(MEM), 'python/bin/python3'))
    expect(hs.args).toEqual(['-c', HS_RUNPY, '--host', '127.0.0.1', '--port', '51002'])
    expect(engine.status()).toBe('running')
    expect(engine.statusDetail()).toBeNull()
    expect(fs.existsSync(join(layout.binDir, 'node'))).toBe(true)
    expect(await engine.hindsight('ember')).toEqual({ apiUrl: 'http://127.0.0.1:51002', bankId: 'ember-default' })
    expect(await engine.ports()).toEqual({ serve: 51001, hindsight: 51002 })
  })

  it('review I2: start({hindsight: true}) runs Hindsight for a restore although the backend is nisso; refused without its pack', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup({ backend: 'nisso' })
    await run(engine.start({ gateway: false, hindsight: true }))
    expect(sp.children.map(nameOf)).toContain('hindsight')
    expect(sp.children.map(nameOf)).not.toContain('gateway')
    await run(engine.stop())
    activate()
    const bare = setup({ backend: 'nisso' }).engine
    await expect(bare.start({ gateway: false, hindsight: true })).rejects.toThrow(/hindsightMissing/)
  })

  it('re-review I2: start({hindsight:true}) on a running nisso engine adds Hindsight instead of returning early', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup({ backend: 'nisso' })
    await run(engine.start())
    expect(sp.children.map(nameOf)).not.toContain('hindsight')
    const before = sp.children.length
    // Joining a start in flight works the same way: once it settles, Hindsight is added.
    await run(engine.start({ gateway: false, hindsight: true }))
    expect(sp.children.slice(before).map(nameOf)).toEqual(['hindsight'])
    expect(engine.status()).toBe('running')
    await run(engine.start({ hindsight: true }))
    expect(sp.children.map(nameOf).filter((n) => n === 'hindsight')).toHaveLength(1)
  })

  it('re-review I2: a forced Hindsight start during an in-flight start waits for it, then adds Hindsight', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup({ backend: 'nisso' })
    const first = engine.start()
    const forced = engine.start({ gateway: false, hindsight: true })
    await run(Promise.all([first, forced]))
    expect(sp.children.map(nameOf).filter((n) => n === 'hindsight')).toHaveLength(1)
  })

  it('review C: nisso mode picks no Hindsight port, not even for a hindsight() read', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine } = setup({ backend: 'nisso' })
    await run(engine.start())
    expect(await engine.hindsight('default')).toEqual({ apiUrl: 'http://127.0.0.1:0', bankId: 'default-default' })
    expect(readEngineState(layout).ports.hindsight).toBeNull()
    expect((await engine.ports()).hindsight).toBeNull()
  })

  it('never passes a reserved port', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    for (const c of sp.calls) for (const a of c.args) expect(['9119', '8888', '9999']).not.toContain(a)
  })

  it('hindsight backend starts hindsight child, nisso does not', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    for (const backend of ['nisso', 'none'] as const) {
      const { engine, sp, nameOf, pp } = setup({ backend })
      await run(engine.start())
      expect(sp.children.map(nameOf)).toEqual(['serve', 'gateway'])
      expect((await engine.ports()).hindsight).toBeNull()
      // Only serve's port: no Hindsight port, no pg0 port picked.
      expect(pp.calls).toHaveLength(1)
      expect(engine.status()).toBe('running')
      await run(engine.stop())
    }
    const { engine, sp, nameOf } = setup({ backend: 'hindsight' })
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['hindsight', 'serve', 'gateway'])
  })

  const managed = () => fs.readFileSync(join(layout.managedDir, 'config.yaml'), 'utf8')

  it('managed policy names nisso_memory by default', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine } = setup({ backend: 'nisso' })
    await run(engine.start())
    expect(managed()).toBe('auth:\n  adopt_external_logins: false\nmemory:\n  provider: nisso_memory\nmodel_catalog:\n  enabled: false\n')
  })

  it('lent folders that cannot be read keep the managed lsp list as it is', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let e = setup({ backend: 'nisso', extra: { lspExclude: () => ['/lent'] } })
    await run(e.engine.start())
    const pinned = managed()
    expect(pinned).toContain('exclude_roots')
    await run(e.engine.stop())
    e = setup({ backend: 'nisso', extra: { lspExclude: () => { throw new Error('unreadable') } } })
    await run(e.engine.start())
    expect(managed()).toBe(pinned)
  })

  it('an owner who never shared, with a sharing.json that cannot be read, starts with the managed file as before', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const userData = dirname(layout.root)
    fs.writeFileSync(join(userData, 'sharing.json'), '')
    const main = 'auth:\n  adopt_external_logins: false\nmemory:\n  provider: nisso_memory\nmodel_catalog:\n  enabled: false\n'
    let e = setup({ backend: 'nisso', extra: { lspExclude: () => everLentIn(userData) } })
    await run(e.engine.start())
    expect(managed()).toBe(main)
    await run(e.engine.stop())
    // the managed file broken too: it is written whole again, and the engine starts
    fs.writeFileSync(join(layout.managedDir, 'config.yaml'), 'auth: [\n')
    e = setup({ backend: 'nisso', extra: { lspExclude: () => everLentIn(userData) } })
    await run(e.engine.start())
    expect(e.engine.status()).toBe('running')
    expect(managed()).toBe(main)
    expect(err).toHaveBeenCalled()
  })

  it('none writes builtin; hindsight without the bundled engine plugin writes builtin too', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    let e = setup({ backend: 'none' })
    await run(e.engine.start())
    expect(managed()).toContain('provider: builtin')
    await run(e.engine.stop())
    e = setup({ backend: 'hindsight' })
    await run(e.engine.start())
    expect(managed()).toContain('provider: builtin')
  })

  it('hindsight plugin bundled: provider set and every profile gets its Hindsight config', async () => {
    vi.useFakeTimers()
    corePack({ hindsightPlugin: true })
    memoryPack()
    activate({ memory: true })
    for (const p of ['ember', 'ops']) fs.mkdirSync(join(layout.home, 'profiles', p), { recursive: true })
    const { engine } = setup({ backend: 'hindsight' })
    await run(engine.start())
    expect(managed()).toContain('provider: hindsight')
    const cfg = (rel: string) => JSON.parse(fs.readFileSync(join(layout.home, rel, 'hindsight', 'config.json'), 'utf8'))
    expect(cfg('.')).toEqual({ mode: 'local_external', api_url: 'http://127.0.0.1:51002', bank_id: 'default-default' })
    expect(cfg('profiles/ember')).toEqual({ mode: 'local_external', api_url: 'http://127.0.0.1:51002', bank_id: 'ember-default' })
    expect(cfg('profiles/ops').bank_id).toBe('ops-default')
  })

  it('no plugin in pack → builtin; the plugin without the Hindsight pack → builtin', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    let e = setup({ backend: 'hindsight' })
    await run(e.engine.start())
    expect(managed()).toContain('provider: builtin')
    await run(e.engine.stop())
    corePack({ hindsightPlugin: true })
    activate()
    e = setup({ backend: 'hindsight' })
    await run(e.engine.start())
    expect(managed()).toContain('provider: builtin')
    expect(e.sp.children.map(e.nameOf)).toEqual(['serve', 'gateway'])
  })

  it('switch away keeps data: the Hindsight configs and its home stay, the provider changes', async () => {
    vi.useFakeTimers()
    corePack({ hindsightPlugin: true })
    memoryPack()
    activate({ memory: true })
    fs.mkdirSync(join(layout.home, 'profiles', 'ember'), { recursive: true })
    let e = setup({ backend: 'hindsight' })
    await run(e.engine.start())
    fs.writeFileSync(join(layout.hindsightPg0, 'data-marker'), 'x')
    const before = snapshotTree(layout.hindsightHome)
    const cfgs = [join(layout.home, 'hindsight', 'config.json'), join(layout.home, 'profiles', 'ember', 'hindsight', 'config.json')].map((f) => fs.readFileSync(f, 'utf8'))
    await run(e.engine.stop())
    e = setup({ backend: 'nisso' })
    await run(e.engine.start())
    expect(managed()).toContain('provider: nisso_memory')
    expect(e.sp.children.map(e.nameOf)).toEqual(['serve', 'gateway'])
    expect(snapshotTree(layout.hindsightHome)).toEqual(before)
    expect([join(layout.home, 'hindsight', 'config.json'), join(layout.home, 'profiles', 'ember', 'hindsight', 'config.json')].map((f) => fs.readFileSync(f, 'utf8'))).toEqual(cfgs)
    expect(readEngineState(layout).memory.active).toBe(MEM)
  })

  it('cli and cliCommand write the same policy', async () => {
    corePack()
    activate()
    const backend = { v: 'none' as MemoryBackend }
    const { engine } = setup({ extra: { memoryBackend: () => backend.v } })
    expect(engine.cliCommand?.()).not.toBeNull()
    expect(managed()).toContain('provider: builtin')
    backend.v = 'nisso'
    await engine.cli?.(['--version'])
    expect(managed()).toContain('provider: nisso_memory')
  })

  it('local dir env only when memory-local active', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    let e = setup({ backend: 'nisso' })
    await run(e.engine.start())
    for (const c of e.sp.calls) expect(c.env.NISSO_MEMORY_LOCAL_DIR).toBeUndefined()
    await run(e.engine.stop())
    writePack(LOCAL, { id: LOCAL, kind: 'memory-local', local: { site: 'local/site', model: 'local/model', python: '3.14' }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' })
    const s = readEngineState(layout)
    writeEngineState(layout, { ...s, memoryLocal: { active: LOCAL } })
    e = setup({ backend: 'nisso' })
    await run(e.engine.start())
    for (const c of e.sp.calls) expect(c.env.NISSO_MEMORY_LOCAL_DIR).toBe(join(layout.runtime(LOCAL), 'local'))
    expect(e.engine.cliCommand?.()?.env.NISSO_MEMORY_LOCAL_DIR).toBe(join(layout.runtime(LOCAL), 'local'))
    await run(e.engine.stop())
    // Review C: a core on another CPython (an upgrade) does not get a site dir built for 3.14.
    fs.mkdirSync(join(layout.runtime(CORE), 'venv', 'lib', 'python3.15'), { recursive: true })
    e = setup({ backend: 'nisso' })
    await run(e.engine.start())
    for (const c of e.sp.calls) expect(c.env.NISSO_MEMORY_LOCAL_DIR).toBeUndefined()
  })

  it('pins the memory side tasks to the main provider\'s cheapest model at start', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n  default: claude-opus-5-5\n')
    const { engine } = setup({ backend: 'nisso' })
    await run(engine.start())
    const cfg = fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')
    expect(cfg).toContain('nisso_memory_extract:\n    provider: anthropic\n    model: claude-haiku-5-5')
    expect(cfg).toContain('nisso_memory_digest:\n    provider: anthropic\n    model: claude-haiku-5-5')
  })

  it('review C: the side-task pins only in nisso mode; a core without the bundled provider writes builtin', async () => {
    vi.useFakeTimers()
    corePack({ noNissoPlugin: true })
    activate()
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n')
    const { engine } = setup({ backend: 'none' })
    await run(engine.start())
    expect(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')).not.toContain('nisso_memory_extract')
    await run(engine.stop())
    const again = setup({ backend: 'nisso' })
    await run(again.engine.start())
    expect(managed()).toContain('provider: builtin')
  })

  it('unverified gateway isolation: no gateway child, status degraded with engine.gatewayUnverified', async () => {
    vi.useFakeTimers()
    corePack({ isolated: false })
    activate()
    const { engine, sp, nameOf } = setup()
    const seen: string[] = []
    engine.on('status', (s) => seen.push(s))
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['serve'])
    expect(engine.status()).toBe('degraded')
    expect(engine.statusDetail()).toBe('engine.gatewayUnverified')
    expect(seen.at(-1)).toBe('degraded')
  })

  it('stop order is gateway, serve, hindsight', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp, k, nameOf } = setup()
    await run(engine.start())
    await run(engine.stop())
    const byPid = new Map(sp.children.map((c) => [c.pid, nameOf(c)]))
    expect(k.calls.filter(([, s]) => s === 'SIGTERM').map(([pid]) => byPid.get(pid))).toEqual(['gateway', 'serve', 'hindsight'])
    expect(engine.status()).toBe('stopped')
    // No restart after the stop.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sp.calls).toHaveLength(3)
  })

  it('quit stop uses the 6 s grace', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp, k } = setup({ exitOnKill: false })
    await run(engine.start())
    const gw = sp.children[1]
    const stopped = engine.stop({ graceMs: 6000 })
    await vi.advanceTimersByTimeAsync(5999)
    expect(k.calls).toEqual([[gw.pid, 'SIGTERM']])
    await vi.advanceTimersByTimeAsync(1)
    expect(k.calls).toEqual([[gw.pid, 'SIGTERM'], [gw.pid, 'SIGKILL']])
    gw.exit(null, 'SIGKILL')
    // The grace is one deadline for the whole sequence: serve is killed at once, not after another 6 s.
    await vi.advanceTimersByTimeAsync(0)
    const serve = sp.children[0]
    expect(k.calls.slice(2)).toEqual([[serve.pid, 'SIGTERM'], [serve.pid, 'SIGKILL']])
    serve.exit(null, 'SIGKILL')
    await run(stopped)
  })

  it('baseUrl is stable and persisted', async () => {
    corePack()
    activate()
    const a = setup()
    expect(await a.engine.baseUrl()).toBe('http://127.0.0.1:51001')
    expect(await a.engine.baseUrl()).toBe('http://127.0.0.1:51001')
    expect(readEngineState(layout).ports.serve).toBe(51001)
    expect(readEngineState(layout).core.active).toBe(CORE)
    const b = setup()
    expect(await b.engine.baseUrl()).toBe('http://127.0.0.1:51001')
    expect(b.pp.calls[0]).toBe(51001)
  })

  it('writes the Hindsight config with the picked port before starting hindsight', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine, sp } = setup()
    const cfg = join(layout.home, 'hindsight', 'config.json')
    let atSpawn: unknown = null
    const orig = sp.spawn
    const spawn: typeof orig = (cmd, args, o) => {
      if (atSpawn === null) atSpawn = JSON.parse(fs.readFileSync(cfg, 'utf8'))
      return orig(cmd, args, o)
    }
    const e2 = createBuiltinEngine({ layout, memoryBackend: () => 'hindsight', spawn, kill: () => undefined, fetch: healthFetch(sp.children).fetch, pickPort: ports().pick, tokenStore: memStore(), procs: { commandOf: () => null, alive: () => false } })
    void engine
    await run(e2.start())
    expect(atSpawn).toMatchObject({ api_url: 'http://127.0.0.1:51002', bank_id: 'default-default' })
  })

  it('a hung serve does not block the status: it reports starting, then running', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine } = setup()
    const p = engine.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.status()).toBe('starting')
    await run(p)
    expect(engine.status()).toBe('running')
  })

  it('a degraded child gives degraded with engine.childDegraded and its name', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp, nameOf } = setup()
    const p = engine.start()
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(0)
      sp.children.filter((c) => nameOf(c) === 'serve').at(-1)!.exit(1)
      await vi.advanceTimersByTimeAsync(20_000)
    }
    await run(p)
    expect(engine.status()).toBe('degraded')
    expect(engine.statusDetail()).toBe('engine.childDegraded')
    expect(engine.statusParams?.()).toEqual({ name: 'serve' })
  })

  it('restartBackend restarts serve only', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp, nameOf } = setup()
    await run(engine.start())
    await run(engine.restartBackend())
    expect(sp.children.map(nameOf)).toEqual(['serve', 'gateway', 'serve'])
    expect(sp.children[1].exited).toBe(false)
    expect(engine.status()).toBe('running')
  })

  it('counts how often the app took serve down, which a crash is not', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp } = setup()
    await run(engine.start())
    expect(engine.serveStops!()).toBe(0)
    sp.children[0].exit(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(engine.serveStops!()).toBe(0)
    await run(engine.restartBackend())
    expect(engine.serveStops!()).toBe(1)
    await run(engine.stop())
    expect(engine.serveStops!()).toBe(2)
  })

  it('version comes from the active packs', async () => {
    corePack()
    memoryPack()
    activate({ memory: true })
    const { engine } = setup()
    expect(await engine.version()).toEqual({ engine: '0.23.6', hindsight: '0.9.1' })
  })

  it('cli runs the pack entry with the isolated env and collects the output', async () => {
    corePack()
    activate()
    const { engine } = setup()
    expect(await engine.cli(['version'])).toEqual({ code: 0, stdout: 'hermes version\n', stderr: '' })
  })

  it('cli runs in the given cwd (inside the engine root)', async () => {
    corePack()
    writePack(CORE, {
      id: CORE, kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'bin/hermes' },
      audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
    }, { 'bin/hermes': '#!/bin/sh\npwd\n' })
    activate()
    const { engine } = setup()
    const r = await engine.cli(['backup', '--quick'], { cwd: layout.backups })
    expect(r.code).toBe(0)
    expect(fs.realpathSync(r.stdout.trim())).toBe(fs.realpathSync(layout.backups))
  })

  it('cli with homeShim: HOME is the engine home shim (created), and a new profile config gets logins off (C1, I1)', async () => {
    writePack(CORE, {
      id: CORE, kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'bin/hermes' },
      audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
    }, { 'bin/hermes': '#!/bin/sh\nmkdir -p "$HERMES_HOME/profiles/$3"\necho "$HOME|$HERMES_HOME"\n' })
    activate()
    const { engine } = setup()
    const r = await engine.cli(['profile', 'create', 'work', '--no-alias'], { homeShim: true })
    expect(r.code).toBe(0)
    expect(r.stdout.trim()).toBe(`${layout.homeShim}|${layout.home}`)
    expect(fs.statSync(layout.homeShim).isDirectory()).toBe(true)
    expect(fs.readFileSync(join(layout.home, 'profiles', 'work', 'config.yaml'), 'utf8')).toContain('adopt_external_logins: false')
    const plain = await engine.cli(['version'])
    expect(plain.stdout.trim().split('|')[0]).toBe(process.env.HOME)
  })

  it('cli: more environment and another time limit for one command', async () => {
    corePack()
    fs.writeFileSync(join(layout.runtime(CORE), 'bin/hermes'), '#!/bin/sh\n[ "$1" = slow ] && exec sleep 20\necho "$EXTRA|$HERMES_HOME"\n', { mode: 0o755 })
    activate()
    const { engine } = setup()
    expect((await engine.cli(['x'], { env: { EXTRA: 'yes' } })).stdout.trim()).toBe(`yes|${layout.home}`)
    expect((await engine.cli(['x'])).stdout.trim()).toBe(`|${layout.home}`)
    const t0 = Date.now()
    expect((await engine.cli(['slow'], { timeoutMs: 200 })).code).not.toBe(0)
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('serve: its pid while it runs, and word of every change, whatever the status says', async () => {
    vi.useFakeTimers()
    corePack({ isolated: false }) // degraded all the time
    activate()
    const { engine, sp, nameOf } = setup()
    const seen: (number | null)[] = []
    const off = engine.onServe!(() => seen.push(engine.servePid!()))
    expect(engine.servePid!()).toBeNull()
    await run(engine.start())
    const first = sp.children.filter((c) => nameOf(c) === 'serve').at(-1)!
    expect(seen).toEqual([first.pid])
    first.exit(1)
    expect(seen).toEqual([first.pid, null])
    await vi.advanceTimersByTimeAsync(5_000)
    const second = sp.children.filter((c) => nameOf(c) === 'serve').at(-1)!
    expect(second.pid).not.toBe(first.pid)
    expect(seen).toEqual([first.pid, null, second.pid])
    await run(engine.stop())
    expect(seen).toEqual([first.pid, null, second.pid, null])
    off()
    await run(engine.start())
    expect(seen).toHaveLength(4)
    await run(engine.stop())
  })

  it('coreHealthy: serve and gateway running, or the gateway gated; false when stopped', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine } = setup()
    expect(engine.coreHealthy?.()).toBe(false)
    await run(engine.start())
    expect(engine.coreHealthy?.()).toBe(true)
    await run(engine.stop())
    expect(engine.coreHealthy?.()).toBe(false)
    corePack({ isolated: false })
    await run(engine.start())
    expect(engine.status()).toBe('degraded')
    expect(engine.coreHealthy?.()).toBe(true)
  })

  it('reaching running records lastHealthyAt', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine } = setup({ extra: { now: () => 12_345 } })
    expect(readEngineState(layout).lastHealthyAt).toBeNull()
    await run(engine.start())
    expect(engine.status()).toBe('running')
    expect(readEngineState(layout).lastHealthyAt).toBe(12_345)
  })

  it('records each child group in state.json and clears it on exit', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp } = setup()
    await run(engine.start())
    const recs = readEngineState(layout).children
    expect(recs.map((r) => r.name)).toEqual(['serve', 'gateway'])
    expect(recs[0]).toMatchObject({ pgid: sp.children[0].pid, cmd: `${join(layout.runtime(CORE), 'bin/hermes')} serve --host 127.0.0.1 --port 51001 --skip-build` })
    await run(engine.stop())
    expect(readEngineState(layout).children).toEqual([])
  })

  it('start reaps recorded orphan groups whose command still matches, and nothing else', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const s = readEngineState(layout)
    s.children = [
      { name: 'serve', pgid: 4001, startedAt: 1, cmd: '/old/bin/hermes serve --port 51001' },
      { name: 'gateway', pgid: 4002, startedAt: 1, cmd: '/old/bin/hermes gateway run' },
      { name: 'hindsight', pgid: 4003, startedAt: 1, cmd: '/old/python -m hindsight_api' }
    ]
    writeEngineState(layout, s)
    const alive = new Set([4001, 4002])
    const kills: [number, string][] = []
    const { engine, sp } = setup({
      extra: {
        kill: (pid, sig) => {
          kills.push([pid, sig])
          if (sig === 'SIGTERM') alive.delete(pid)
        },
        procs: {
          commandOf: (pid) => (pid === 4001 ? '/py /old/bin/hermes serve --port 51001' : pid === 4002 ? 'Safari' : null),
          alive: (pid) => alive.has(pid),
          sleep: async () => undefined
        }
      }
    })
    await run(engine.start())
    expect(kills.filter(([pid]) => pid >= 4000)).toEqual([[4001, 'SIGTERM']])
    expect(sp.calls.length).toBe(2)
    expect(readEngineState(layout).children.map((r) => r.pgid)).toEqual(sp.children.map((c) => c.pid))
  })

  it('a hindsight cmd that binds a non-loopback host is refused', async () => {
    vi.useFakeTimers()
    corePack()
    writePack(MEM, {
      id: MEM, kind: 'memory',
      hindsight: { version: '0.5.0', python: 'python/bin/python3', cmd: ['{python}', '-m', 'hindsight_api', '--host', '0.0.0.0', '--port', '{port}'], health: '/health' },
      audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
    })
    activate({ memory: true })
    const { engine, sp, nameOf } = setup()
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['serve', 'gateway'])
  })

  it('a hindsight cmd with --host=127.0.0.1 is kept as is', async () => {
    vi.useFakeTimers()
    corePack()
    writePack(MEM, {
      id: MEM, kind: 'memory',
      hindsight: { version: '0.5.0', python: 'python/bin/python3', cmd: ['{python}', '-m', 'hindsight_api', '--host=127.0.0.1', '--port', '{port}'], health: '/health' },
      audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
    })
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    expect(sp.calls[0].args).toEqual(['-m', 'hindsight_api', '--host=127.0.0.1', '--port', '51002'])
  })

  it('serve gets a generated token by default, kept across runs', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const store = memStore()
    const a = setup({ extra: { tokenStore: store } })
    await run(a.engine.start())
    // The pinned serve reads its token from HERMES_DASHBOARD_SESSION_TOKEN (hermes_cli/web_server_session_token.py:16).
    expect(SERVE_TOKEN_ENV).toBe('HERMES_DASHBOARD_SESSION_TOKEN')
    const token = a.sp.calls[0].env[SERVE_TOKEN_ENV]
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(a.engine.serveAuth()).toEqual({ token })
    expect(a.sp.calls[1].env[SERVE_TOKEN_ENV]).toBeUndefined()
    await run(a.engine.stop())
    const b = setup({ extra: { tokenStore: store } })
    expect(b.engine.serveAuth()).toEqual({ token })
    const c = setup({ extra: { tokenStore: memStore(), noAuth: true } })
    expect(c.engine.serveAuth()).toEqual({ noAuth: true })
  })

  it('a start after a stop during start starts again', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp, nameOf } = setup()
    const first = engine.start()
    await vi.advanceTimersByTimeAsync(100)
    await run(engine.stop())
    await run(first)
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['serve', 'serve', 'gateway'])
    expect(engine.status()).toBe('running')
  })

  it('restartBackend after a stop does not start serve again', async () => {
    vi.useFakeTimers()
    corePack()
    activate()
    const { engine, sp } = setup({ exitOnKill: false })
    await run(engine.start())
    const restart = engine.restartBackend()
    await vi.advanceTimersByTimeAsync(0)
    const stopped = engine.stop({ graceMs: 0 })
    for (const c of sp.children) c.exit(null, 'SIGTERM')
    await run(Promise.all([restart, stopped]))
    expect(sp.calls).toHaveLength(2)
    expect(engine.status()).toBe('stopped')
  })
})

describe('the LLM bridge (spec 2026-12-11: Hindsight on the subscription)', () => {
  const BRIDGE_SCRIPT = () => join(layout.runtime(CORE), 'hermes/hermes-agent/plugins/memory/nisso_memory/__main__.py')
  const keyed = () => {
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n  default: claude-main\n')
    fs.writeFileSync(join(layout.home, '.env'), 'ANTHROPIC_API_KEY=sk-ant-SECRET\n')
  }

  it('starts before Hindsight with the engine env and a token in env only; hindsight.env names the bridge, no key', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    keyed()
    const { engine, sp, nameOf, hf } = setup()
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['llm-bridge', 'hindsight', 'serve', 'gateway'])
    const [bridge, hs] = sp.calls
    const port = readEngineState(layout).ports.llmBridge!
    expect(port).toBe(51004)
    expect(bridge.cmd).toBe(join(layout.runtime(CORE), 'venv/bin/python3'))
    expect(bridge.args).toEqual(['-I', BRIDGE_SCRIPT(), 'bridge', '--port', String(port), '--max-concurrent', '4'])
    expect(hs.env.HINDSIGHT_API_LLM_MAX_CONCURRENT).toBe('4')
    expect(hs.env.HINDSIGHT_API_LLM_TIMEOUT).toBe('150')
    expect(bridge.cwd).toBe(layout.home)
    // The engine child env: the engine home, the managed scope, Claude Code's login dir off.
    expect(bridge.env.HERMES_HOME).toBe(layout.home)
    expect(bridge.env.HERMES_MANAGED_DIR).toBe(layout.managedDir)
    expect(bridge.env.CLAUDE_CONFIG_DIR).toBe(layout.claudeConfigDir)
    const token = bridge.env.NISSO_LLM_BRIDGE_TOKEN!
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(bridge.args.join(' ')).not.toContain(token)
    expect(readEngineState(layout).children.find((r) => r.name === 'llm-bridge')?.cmd).not.toContain(token)
    // Hindsight: the bridge as its OpenAI provider, the token as its key; never the provider key.
    expect(hs.env.HINDSIGHT_API_LLM_PROVIDER).toBe('openai')
    expect(hs.env.HINDSIGHT_API_LLM_BASE_URL).toBe(`http://127.0.0.1:${port}/v1`)
    expect(hs.env.HINDSIGHT_API_LLM_MODEL).toBe('nisso-aux')
    expect(hs.env.HINDSIGHT_API_LLM_API_KEY).toBe(token)
    expect(hs.env.NISSO_LLM_BRIDGE_TOKEN).toBeUndefined()
    const file = fs.readFileSync(layout.hindsightEnv, 'utf8')
    expect(file).toContain(`HINDSIGHT_API_LLM_API_KEY=${token}\n`)
    expect(file).not.toContain('sk-ant-SECRET')
    expect(fs.statSync(layout.hindsightEnv).mode & 0o777).toBe(0o600)
    // Ready only when GET /v1/models answers (the health fetch carries the token).
    expect(hf.urls).toContain(`http://127.0.0.1:${port}/v1/models`)
    // The serve and gateway children never see the token.
    for (const c of sp.calls.slice(2)) expect(c.env.NISSO_LLM_BRIDGE_TOKEN).toBeUndefined()
    // The bridge's aux task is pinned in Hindsight mode.
    expect(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')).toContain('nisso_hindsight:')
  })

  it('the health check sends the bearer token', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    const auths: (string | null)[] = []
    const sp = fakeSpawn()
    const inner = healthFetch(sp.children)
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/models')) auths.push(new Headers(init?.headers).get('authorization'))
      return inner.fetch(input, init)
    }) as typeof fetch
    const { engine } = setup({ extra: { spawn: sp.spawn, fetch: f, kill: fakeKill({ children: sp.children, exitOn: ['SIGTERM', 'SIGKILL'] }).kill } })
    await run(engine.start())
    expect(auths.length).toBeGreaterThan(0)
    expect(auths[0]).toBe(`Bearer ${sp.calls[0].env.NISSO_LLM_BRIDGE_TOKEN}`)
  })

  it('a fresh token every start; the port is persisted and reused', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    const { engine, sp } = setup()
    await run(engine.start())
    const first = sp.calls[0].env.NISSO_LLM_BRIDGE_TOKEN
    const port = readEngineState(layout).ports.llmBridge
    await run(engine.stop())
    await run(engine.start())
    const again = sp.calls.find((c, i) => i > 0 && c.args.includes('bridge'))!
    expect(again.env.NISSO_LLM_BRIDGE_TOKEN).not.toBe(first)
    expect(again.args[again.args.indexOf('--port') + 1]).toBe(String(port))
    expect(readEngineState(layout).ports.llmBridge).toBe(port)
    const { readHindsightEnv } = await import('./builtin-config')
    expect(readHindsightEnv(layout).HINDSIGHT_API_LLM_API_KEY).toBe(again.env.NISSO_LLM_BRIDGE_TOKEN)
  })

  it('supervised: a dead bridge is restarted with the same token; stopped after Hindsight', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    const { engine, sp, k, nameOf } = setup()
    await run(engine.start())
    const token = sp.calls[0].env.NISSO_LLM_BRIDGE_TOKEN
    sp.children[0].exit(1)
    await vi.advanceTimersByTimeAsync(5_000)
    const bridges = sp.children.filter((c) => nameOf(c) === 'llm-bridge')
    expect(bridges).toHaveLength(2)
    expect(bridges[1].call.env.NISSO_LLM_BRIDGE_TOKEN).toBe(token)
    const before = k.calls.length
    await run(engine.stop())
    const byPid = new Map(sp.children.map((c) => [c.pid, nameOf(c)]))
    expect(k.calls.slice(before).filter(([, s]) => s === 'SIGTERM').map(([pid]) => byPid.get(pid))).toEqual(['gateway', 'serve', 'hindsight', 'llm-bridge'])
  })

  it('a forced Hindsight in nisso mode (a restore) pins the bridge task too, and the pin goes after the stop', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    keyed()
    const { engine, sp, nameOf } = setup({ backend: 'nisso' })
    await run(engine.start())
    const cfg = () => fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')
    expect(cfg()).not.toContain('nisso_hindsight:')
    await run(engine.start({ hindsight: true }))
    expect(sp.children.map(nameOf)).toContain('llm-bridge')
    expect(cfg()).toContain('nisso_hindsight:')
    expect(cfg()).toContain('nisso_memory_extract:')
    await run(engine.stop())
    await run(engine.start())
    expect(cfg()).not.toContain('nisso_hindsight:')
  })

  it('ports never collide with a sibling child\'s: a persisted duplicate and a re-offered sibling port are both refused', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    const s = defaultEngineState()
    s.core.active = CORE
    s.memory.active = MEM
    s.ports = { ...s.ports, serve: 51001, hindsight: 51002, postgres: 51003, llmBridge: 51002 }
    writeEngineState(layout, s)
    // A picker that would hand out Hindsight's (not yet bound) port again.
    const offers = [51002, 51003, 51009]
    const avoided: (readonly number[] | undefined)[] = []
    const pick = async (preferred: number | null, avoid?: readonly number[]) => {
      avoided.push(avoid)
      return preferred ?? offers.shift()!
    }
    const { engine } = setup({ extra: { pickPort: pick } })
    await run(engine.start())
    const ports = readEngineState(layout).ports
    expect(ports).toEqual({ serve: 51001, hindsight: 51002, postgres: 51003, llmBridge: 51009, hindsightInner: null, peerGate: null, peerPostgres: null })
    expect(avoided.at(-1)).toEqual(expect.arrayContaining([51001, 51002, 51003]))
  })

  it('nisso mode: no bridge, no bridge port', async () => {
    vi.useFakeTimers()
    corePack({ bridge: true })
    memoryPack()
    activate({ memory: true })
    const { engine, sp, nameOf } = setup({ backend: 'nisso' })
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['serve', 'gateway'])
    expect(readEngineState(layout).ports.llmBridge).toBeNull()
  })

  it('an older core (no plugins.llmBridge): no bridge, hindsight.env as before (the key path)', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { writeHindsightEnv } = await import('./builtin-config')
    writeHindsightEnv(layout, { provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'sk-ant-OLD' })
    const { engine, sp, nameOf } = setup()
    await run(engine.start())
    expect(sp.children.map(nameOf)).toEqual(['hindsight', 'serve', 'gateway'])
    expect(sp.calls[0].env.HINDSIGHT_API_LLM_API_KEY).toBe('sk-ant-OLD')
    expect(sp.calls[0].env.HINDSIGHT_API_LLM_BASE_URL).toBeUndefined()
  })

  it('an older core after a bridge core (rollback): the dead bridge URL is replaced by the key path, or removed', async () => {
    vi.useFakeTimers()
    corePack()
    memoryPack()
    activate({ memory: true })
    const { writeHindsightBridgeEnv, readHindsightEnv } = await import('./builtin-config')
    writeHindsightBridgeEnv(layout, { port: 51099, token: 'd'.repeat(64) })
    keyed()
    const { engine, sp } = setup()
    await run(engine.start())
    expect(readHindsightEnv(layout)).toEqual({ HINDSIGHT_API_LLM_PROVIDER: 'anthropic', HINDSIGHT_API_LLM_MODEL: 'claude-haiku-5-5', HINDSIGHT_API_LLM_API_KEY: 'sk-ant-SECRET' })
    expect(sp.calls[0].env.HINDSIGHT_API_LLM_BASE_URL).toBeUndefined()
    await run(engine.stop())
    // No keyed main provider (an OAuth sign-in): no LLM, as before the bridge.
    fs.writeFileSync(join(layout.home, '.env'), '')
    writeHindsightBridgeEnv(layout, { port: 51099, token: 'd'.repeat(64) })
    await run(engine.start())
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })
})
