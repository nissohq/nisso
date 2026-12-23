import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { join } from 'node:path'
import { nodeExec } from '../../core/exec'
import { ownPostgres } from '../../core/memhome/postgres'
import { MemoryRunner, type RunnerStatus } from '../../core/memhome/runner'
import { readMemoryHome } from '../../core/memhome/state'
import { LocalizedError } from '../../shared/i18n/errors'
import type { MemoryBackend } from '../../shared/engine'
import { disableExternalLogins, lspExcludeFor, managedMemoryProvider, pinMemoryAuxModels, profileNames, writeHindsightBridgeEnv, writeHindsightConfig, writeHindsightEnv, writeManagedPolicy, readHindsightEnv } from './builtin-config'
import { childEnv, hindsightModelDirs, writeNodeShim } from './env'
import { isBridgeHindsightEnv, LLM_BRIDGE_CHILD, LLM_BRIDGE_MAX_CONCURRENT, LLM_BRIDGE_TOKEN_ENV } from './llm-bridge'
import { writeHindsightLlmFromMain } from './main-model'
import { coreCpython, llmBridgeEntry, memoryLocalDir, readPackManifest, type PackManifest } from './pack-manifest'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import { ensureProviderPlugins } from './provider-plugins'
import { pickPort as defaultPickPort, RESERVED_PORTS } from './ports'
import { pickDbPort, stopEnginePostgres } from './pg0'
import { reapOrphans, type ChildRecord, type ReapOptions } from './reap'
import { stopStrayGateway } from './stray-gateway'
import { readEngineState, writeEngineState } from './state'
import { DEFAULT_GRACE_MS, Supervised, type ChildName, type KillFn, type SpawnFn } from './supervisor'
import type { CliResult, Engine, EngineStatus, EngineVersion } from './types'

const HEALTH_TIMEOUT_MS = 5_000
const CLI_TIMEOUT_MS = 60_000
const CLI_MAX_BUFFER = 10 * 1024 * 1024

export interface BuiltinEngineOptions {
  layout: BuiltinLayout
  /** The chosen memory backend (prefs.engine.memory): Hindsight runs only for 'hindsight'. */
  memoryBackend: () => MemoryBackend
  spawn?: SpawnFn
  kill?: KillFn
  fetch?: typeof fetch
  /** `avoid`: ports this engine already uses or is about to bind (its other children): never returned. */
  pickPort?: (preferred: number | null, avoid?: readonly number[]) => Promise<number>
  now?: () => number
  /** Where the generated serve token lives (safeStorage-encrypted in production, see create.ts). */
  tokenStore?: { load(): string | null; save(token: string): void }
  /** Run serve without auth. Off by default; Task 15 may turn it on only after proving that serve rejects a
   * foreign Host, a foreign Origin and a foreign WebSocket Origin. */
  noAuth?: boolean
  /** Process lookups for reaping orphans of a crashed run (ps, kill -0). */
  procs?: Pick<ReapOptions, 'commandOf' | 'alive' | 'sleep' | 'waitMs'>
  /** Every folder ever lent: no language server starts there. */
  lspExclude?: () => string[]
  /** Signals one process: the engine's pg0 postgres, which runs outside Hindsight's group. */
  killPid?: KillFn
  /** Something answers on this loopback port (the persisted postgres port is not reused then). */
  portInUse?: (port: number) => Promise<boolean>
  /** The app's shipped model-provider plugins (`engine-plugins/`): copied into every profile home before serve. */
  providerPluginsDir?: string
  /** The dir of `memory-home.json` (core/memhome): with one, the memory is on two machines. None: never. */
  memoryHomeDir?: string
}

/** The env var that hands serve its token: the pinned serve reads HERMES_DASHBOARD_SESSION_TOKEN (a literal, or
 * `file:<path>`; hermes_cli/web_server_session_token.py:16-37) and accepts `Authorization: Bearer` (web_server.py:302-313).
 * Auth is enforced on loopback too, and a foreign HTTP Origin is not refused (CORS only), so the token stays (Task 15). */
export const SERVE_TOKEN_ENV = 'HERMES_DASHBOARD_SESSION_TOKEN'

export type ServeAuth = { token: string } | { noAuth: true }

export type BuiltinEngine = Engine & {
  ports(): Promise<{ serve: number; hindsight: number | null }>
  /** How the app authenticates to the built-in serve: the generated token (default) or no auth (flag). */
  serveAuth(): ServeAuth
  /** The memory on two machines (core/memhome). */
  memoryHome: {
    /** Follows memory-home.json as it is now; resolves when the gate and Hindsight do. */
    follow(): Promise<void>
    /** Stops Hindsight and its Postgres and starts both again (a setting that needs it). */
    restartDatabase(): Promise<void>
    status(): (RunnerStatus & { waiting: number }) | null
    /** This Mac's ends of the tunnel, and what the other machine reaches through it. */
    ports(): Promise<{ gate: number; postgres: number; peerGate: number; peerPostgres: number }>
  }
}

/** The Hindsight argv bound to loopback: `--host 127.0.0.1` added when missing; null when the pack binds another host.
 * hindsight-api 0.9.1's flag is `--host`, and its default is 0.0.0.0 (hindsight_api/main.py:119-123, config.py:536). */
export function loopbackHindsightArgv(argv: string[]): string[] | null {
  let host: string | null = null
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host') host = argv[i + 1] ?? ''
    else if (argv[i].startsWith('--host=')) host = argv[i].slice('--host='.length)
  }
  if (host === null) return [...argv, '--host', '127.0.0.1']
  return host === '127.0.0.1' ? argv : null
}

/** Healthy for upgrade and cleanup: running, or the deliberate gateway isolation gate (every started child runs). */
export { isHealthy } from '../../shared/engine'

interface Active {
  core: { dir: string; m: PackManifest & { hermes: NonNullable<PackManifest['hermes']> } }
  memory: { dir: string; m: PackManifest & { hindsight: NonNullable<PackManifest['hindsight']> } } | null
  /** The memory-local pack's dir (its `local` block's parent): NISSO_MEMORY_LOCAL_DIR for the engine children. */
  memoryLocal: string | null
}

/**
 * The app-owned engine under `<userData>/engine`: Hindsight (optional), `hermes serve` and the gateway, each a
 * supervised child in its own process group, on ports the app picks (never 9119/8888/9999).
 */
export function createBuiltinEngine(o: BuiltinEngineOptions): BuiltinEngine {
  const { layout } = o
  const fetchFn = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const pick = o.pickPort ?? ((p: number | null, avoid: readonly number[] = []) => defaultPickPort(p, { reserved: [...RESERVED_PORTS, ...avoid] }))
  const now = o.now ?? Date.now
  const events = new EventEmitter()

  let base: EngineStatus = 'stopped'
  let gatewayGated = false
  /** The start in flight leaves the gateway out (a move's trial). */
  let noGateway = false
  /** This run starts Hindsight whatever the backend (a move restoring its database, review I2). */
  let forceHindsight = false
  /** The LLM bridge runs (from its start until stop()): its aux task stays pinned, whatever the backend. */
  let bridgeOn = false
  let children: Supervised[] = []
  let lastStatus: EngineStatus = 'stopped'
  let lastDetail: string | null = null
  let lastParams: Record<string, string> = {}
  let starting: Promise<void> | null = null
  /** A start is in flight: 'starting' until it has spawned every child it will. */
  let inStart = false
  /** Bumped by stop(): a start in flight notices it after each await and spawns nothing more. */
  let runId = 0

  // ---- serve auth: a generated token by default ----
  let token: string | null = null
  const serveAuth = (): ServeAuth => {
    if (o.noAuth === true) return { noAuth: true }
    if (token) return { token }
    let t: string | null = null
    try {
      t = o.tokenStore?.load() ?? null
    } catch {
      t = null
    }
    if (!t || !/^[0-9a-f]{64}$/.test(t)) {
      t = randomBytes(32).toString('hex')
      try {
        o.tokenStore?.save(t)
      } catch {
        /* not persisted: this run still uses it (serve gets it at every start) */
      }
    }
    token = t
    return { token }
  }

  // ---- child groups in state.json, for reaping after a crash ----
  const editRecords = (f: (r: ChildRecord[]) => ChildRecord[]) => {
    try {
      const s = readEngineState(layout)
      writeEngineState(layout, { ...s, children: f(s.children) })
    } catch {
      /* the record is best effort; supervision goes on */
    }
  }

  /** The active packs, or null (= missing) when no core is active or its pack.json is invalid. */
  const active = (): Active | null => {
    const s = readEngineState(layout)
    if (!s.core.active) return null
    let core: Active['core']
    try {
      const dir = layout.runtime(s.core.active)
      const m = readPackManifest(dir)
      if (m.kind !== 'core' || !m.hermes) return null
      core = { dir, m: m as Active['core']['m'] }
    } catch {
      return null
    }
    let memory: Active['memory'] = null
    if (s.memory.active) {
      try {
        const dir = layout.runtime(s.memory.active)
        const m = readPackManifest(dir)
        if (m.kind === 'memory' && m.hindsight) memory = { dir, m: m as NonNullable<Active['memory']>['m'] }
      } catch {
        memory = null
      }
    }
    let local: string | null = null
    if (s.memoryLocal.active) {
      try {
        const dir = layout.runtime(s.memoryLocal.active)
        const m = readPackManifest(dir)
        // Review C: its site dir is built for one CPython; after a core upgrade to another one it is not used (FTS
        // only) rather than crash the embedder on import. An unknown core version does not veto it.
        const py = coreCpython(core.dir, core.m)
        if (m.kind === 'memory-local' && m.local && (py === null || py === m.local.python)) local = memoryLocalDir(dir, m)
      } catch {
        local = null
      }
    }
    return { core, memory, memoryLocal: local }
  }

  // ---- ports: picked once per run, persisted in state.json ----
  type PortSlot = 'serve' | 'hindsight' | 'postgres' | 'llmBridge' | 'hindsightInner' | 'peerGate' | 'peerPostgres'
  const SLOTS: PortSlot[] = ['serve', 'hindsight', 'postgres', 'llmBridge', 'hindsightInner', 'peerGate', 'peerPostgres']
  const portCache: Partial<Record<PortSlot, Promise<number>>> = {}
  const picked: Partial<Record<PortSlot, number>> = {}
  /** A port for `which` that is none of the engine's other slots (picked this run, or persisted): a sibling picked but
   * not yet bound (Hindsight, its pg0, the bridge) would otherwise look free and could be handed out twice. A persisted
   * duplicate goes to the slot that picks first; the later one then avoids it as picked. */
  const pickApart = (which: PortSlot) => async (preferred: number | null): Promise<number> => {
    const persisted = readEngineState(layout).ports
    const own = persisted[which]
    const avoid = SLOTS.filter((s) => s !== which)
      .flatMap((s) => [picked[s], persisted[s] !== own ? persisted[s] : undefined])
      .filter((p): p is number => typeof p === 'number')
    let pref = preferred !== null && avoid.includes(preferred) ? null : preferred
    for (let i = 0; i < 10; i++) {
      const p = await pick(pref, avoid)
      if (!avoid.includes(p)) return p
      pref = null
    }
    throw new LocalizedError('engine.noFreePort')
  }
  const port = (which: PortSlot): Promise<number> => {
    portCache[which] ??= (async () => {
      const persisted = readEngineState(layout).ports[which]
      // postgres: also nothing may answer there (it would be another user's or app's server, never ours: ours was
      // stopped before), so a taken persisted port is replaced and the new one persisted.
      const p = which === 'postgres' ? await pickDbPort(persisted, { pick: pickApart(which), inUse: o.portInUse }) : await pickApart(which)(persisted)
      picked[which] = p
      const s = readEngineState(layout)
      if (s.ports[which] !== p) writeEngineState(layout, { ...s, ports: { ...s.ports, [which]: p } })
      return p
    })().catch((e) => {
      delete portCache[which]
      throw e
    })
    return portCache[which]!
  }
  const memoryOn = (a: Active | null): boolean => !!a?.memory && (o.memoryBackend() === 'hindsight' || forceHindsight)
  /** Every folder ever lent; null when they cannot be read (then the managed file's lsp list stays as it is: taking
   * that for "nothing lent" would let language servers into them). */
  const lentNow = (): string[] | null => {
    try {
      return o.lspExclude?.() ?? []
    } catch (e) {
      console.error('Engine: the lent folders cannot be read; the language server exclusions stay as they are:', e instanceof Error ? e.message : e)
      return null
    }
  }
  /** The managed scope for this run: login opt-out plus the memory provider of the chosen backend. */
  const policy = (a: Active | null) => {
    const lent = lentNow()
    writeManagedPolicy(layout, {
      lspExclude: lent === null ? 'keep' : lspExcludeFor(layout, lent),
      memoryProvider: managedMemoryProvider(o.memoryBackend(), { nissoPlugin: !!a?.core.m.plugins?.nissoMemory, hindsightPlugin: !!a?.core.m.plugins?.hindsight, hindsightPack: !!a?.memory })
    })
  }
  /** nisso_memory's side tasks on the cheapest model; a broken profile config only costs the pin (logged). */
  const pinAux = () => {
    try {
      // nisso_memory's side tasks only in nisso mode, the LLM bridge's task only in Hindsight mode: another backend drops
      // the app's own pins (review C).
      pinMemoryAuxModels(layout, { enabled: o.memoryBackend() === 'nisso', hindsight: o.memoryBackend() === 'hindsight' || bridgeOn })
    } catch (e) {
      console.error('Engine: could not pin the memory side tasks:', e instanceof Error ? e.message : e)
    }
  }
  /** Every profile's `hindsight/config.json` (local_external, its own bank): the engine-side Hindsight provider reads
   * it (Task 23; the vendored plugin never falls back to ~/.hindsight), and the app's writers use the same bank. */
  const hindsightConfigs = (hsPort: number) => {
    writeHindsightConfig(layout, hsPort)
    for (const p of profileNames(layout)) writeHindsightConfig(layout, hsPort, p)
  }
  const engineChildEnv = (a: Active | null, opts: { homeShim?: boolean } = {}) =>
    childEnv('engine', layout, process.env, {}, { ...opts, memoryLocalDir: a?.memoryLocal ?? null })
  /** The engine's pg0 postgres (outside every group): fast shutdown by its own postmaster.pid, if it is ours. */
  const stopPostgres = (waitMs?: number) =>
    stopEnginePostgres(layout, { commandOf: o.procs?.commandOf, alive: o.procs?.alive, sleep: o.procs?.sleep, killPid: o.killPid, waitMs }).catch((e) => {
      console.error('Engine: could not stop the engine postgres:', e instanceof Error ? e.message : e)
      return 'none' as const
    })
  /** A gateway of this home that is not our child (stray-gateway.ts): only called while ours is down. */
  const stopStray = (waitMs?: number) =>
    stopStrayGateway(layout, { commandOf: o.procs?.commandOf, alive: o.procs?.alive, sleep: o.procs?.sleep, killPid: o.killPid, waitMs }).catch((e) => {
      console.error('Engine: could not stop a leftover gateway:', e instanceof Error ? e.message : e)
      return false
    })
  const baseUrl = async () => `http://127.0.0.1:${await port('serve')}`

  // ---- status ----
  const compute = (): { status: EngineStatus; detail: string | null; params: Record<string, string> } => {
    if (base !== 'running') return { status: base, detail: null, params: {} }
    const bad = children.find((c) => c.state() === 'degraded')
    if (bad) return { status: 'degraded', detail: 'engine.childDegraded', params: { name: bad.name } }
    if (inStart || children.some((c) => c.state() !== 'running')) return { status: 'starting', detail: null, params: {} }
    // Own decision: the gateway runs only with a proven HERMES_HOME isolation (spec: "if it can't be proven, stop and ask").
    if (gatewayGated && !noGateway) return { status: 'degraded', detail: 'engine.gatewayUnverified', params: {} }
    return { status: 'running', detail: null, params: {} }
  }
  let lastCoreOk = false
  const coreHealthy = (): boolean =>
    base === 'running' && !inStart && children.find((c) => c.name === 'serve')?.state() === 'running' &&
    (gatewayGated || children.find((c) => c.name === 'gateway')?.state() === 'running')
  let lastServePid: number | null = null
  let serveStops = 0
  const servePid = (): number | null => {
    const serve = children.find((c) => c.name === 'serve')
    return base === 'running' && serve?.state() === 'running' ? serve.pid() : null
  }
  const update = () => {
    const c = compute()
    const changed = c.status !== lastStatus || c.detail !== lastDetail || JSON.stringify(c.params) !== JSON.stringify(lastParams)
    // Upgrade cleanup (upgrade.ts) removes the previous pack only after the new one has been healthy. The core
    // decides (serve, gateway unless gated): a degraded Hindsight alone does not hold the cleanup back.
    const core = coreHealthy()
    const becameHealthy = core && !lastCoreOk
    lastCoreOk = core
    if (becameHealthy) {
      try {
        writeEngineState(layout, { ...readEngineState(layout), lastHealthyAt: now() })
      } catch {
        /* best effort */
      }
    }
    lastStatus = c.status
    lastDetail = c.detail
    lastParams = c.params
    if (changed) events.emit('status', c.status)
    const pid = servePid()
    if (pid !== lastServePid) {
      lastServePid = pid
      events.emit('serve')
    }
  }
  const setBase = (s: EngineStatus) => {
    base = s
    update()
  }

  const health = (url: string, token?: string) => async (): Promise<boolean> => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS), ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) })
    return res.ok
  }
  const ensureDir = (d: string) => fs.mkdirSync(assertBuiltinPath(d, layout), { recursive: true })
  const supervised = (name: ChildRecord['name'], cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, h: (() => Promise<boolean>) | null, before?: () => Promise<unknown>) => {
    const c = new Supervised({
      name, cmd, args, env, cwd,
      logFile: assertBuiltinPath(join(layout.logs, `${name}.log`), layout),
      health: h, before, spawn: o.spawn, kill: o.kill, now,
      onSpawn: (pgid, argv) => editRecords((r) => [...r.filter((x) => x.pgid !== pgid), { name, pgid, startedAt: now(), cmd: argv.join(' ') }]),
      onExit: (pgid) => editRecords((r) => r.filter((x) => x.pgid !== pgid))
    })
    c.on('state', update)
    return c
  }
  const startChild = async (c: Supervised, id: number): Promise<boolean> => {
    if (id !== runId) return false
    children.push(c)
    update()
    try {
      await c.start()
    } catch {
      /* it keeps retrying (backoff) or is degraded: the status says so */
    }
    return id === runId
  }

  async function doStart(): Promise<void> {
    const id = runId
    const a = active()
    if (!a) {
      setBase('missing')
      return
    }
    gatewayGated = false
    setBase('running') // aggregated: 'starting' until every child runs
    // A crashed run may have left its groups behind: end those first (only when their command line still matches).
    const orphans = readEngineState(layout).children
    if (orphans.length) {
      await reapOrphans(orphans, { kill: o.kill, ...o.procs })
      editRecords(() => [])
      if (id !== runId) return
    }
    // A crashed run's postgres outlives every group: stopped here, before a Hindsight could reuse it on its old port.
    await stopPostgres()
    if (id !== runId) return
    await stopStray()
    if (id !== runId) return
    ensureDir(layout.home)
    ensureDir(layout.logs)
    ensureDir(layout.claudeConfigDir)
    // Never Claude Code's login (fix wave I1): before any child can resolve an Anthropic token. The managed scope covers
    // every profile, also later ones; the per-profile line is belt and braces.
    policy(a)
    disableExternalLogins(layout)
    if (o.providerPluginsDir) ensureProviderPlugins(layout, o.providerPluginsDir)
    pinAux()
    writeNodeShim(layout)
    const engineEnv = engineChildEnv(a)
    const auth = serveAuth()
    const serveEnv: NodeJS.ProcessEnv = 'token' in auth ? { ...engineEnv, [SERVE_TOKEN_ENV]: auth.token } : engineEnv
    const entry = join(a.core.dir, a.core.m.hermes.entry)
    // The serve port first: baseUrl() may already have fixed it, and it is the one the app depends on.
    const servePort = await port('serve')
    if (id !== runId) return

    if (memoryOn(a) && !(await startHindsight(a, id))) return

    const serve = supervised('serve', entry, ['serve', '--host', '127.0.0.1', '--port', String(servePort), '--skip-build'], serveEnv, layout.home,
      health(`http://127.0.0.1:${servePort}/api/health`))
    if (!(await startChild(serve, id))) return

    if (noGateway) {
      gatewayGated = true
      update()
    } else if (a.core.m.audit.gatewayFleetIsolated === true) {
      // Before every start: a worker may have started one while ours was down, and the engine lets only one in.
      const gw = supervised('gateway', entry, ['gateway', 'run', '--external-supervisor'], engineEnv, layout.home, null, () => stopStray())
      await startChild(gw, id)
    } else {
      gatewayGated = true
      update()
    }
  }

  /** The gate and what follows memory-home.json; null while the memory is on this Mac alone. */
  let runner: MemoryRunner | null = null

  /** Hindsight (and the pg0 it starts) as a child; false when the run was superseded. */
  async function startHindsight(a: Active, id: number): Promise<boolean> {
    const hsPort = await port('hindsight')
    if (id !== runId) return false
    await port('postgres')
    if (id !== runId) return false
    hindsightConfigs(hsPort)
    const bridge = llmBridgeEntry(a.core.dir, a.core.m)
    if (bridge) {
      if (!(await startBridge(a, bridge, id))) return false
    } else if (isBridgeHindsightEnv(readHindsightEnv(layout))) {
      // An older core after a bridge core (a rollback): no bridge to point at, so today's key path (or no LLM).
      if (!writeHindsightLlmFromMain(layout)) writeHindsightEnv(layout, null)
    }
    if (o.memoryHomeDir && readMemoryHome(o.memoryHomeDir)) return startMemoryHome(a, id)
    return startHindsightChild(a, id, hsPort, false)
  }

  /** The memory on two machines: the gate takes the port the bots know, Hindsight moves behind it. */
  async function startMemoryHome(a: Active, id: number): Promise<boolean> {
    const gatePort = await port('hindsight')
    const inner = await port('hindsightInner')
    const peerGate = await port('peerGate')
    if (id !== runId) return false
    const r = new MemoryRunner({
      dataDir: o.memoryHomeDir!,
      layout,
      gatePort,
      local: () => `http://127.0.0.1:${inner}`,
      peer: () => `http://127.0.0.1:${peerGate}`,
      start: async (quiet) => void (await startHindsightChild(a, id, inner, quiet)),
      stop: stopHindsightChild,
      database: async () => {
        const mem = a.memory!
        const pgPort = await port('postgres')
        if (id === runId) await ownPostgres({ layout, packDir: mem.dir, python: mem.m.hindsight.python, exec: nodeExec(), port: pgPort }).start()
      }
    })
    runner = r
    try {
      await r.follow()
    } catch (e) {
      console.error('Engine: the memory gate did not start:', e instanceof Error ? e.message : e)
    }
    return id === runId
  }

  async function stopHindsightChild(): Promise<void> {
    const c = find('hindsight')
    if (!c) return
    await c.stop()
    c.removeAllListeners('state')
    children = children.filter((x) => x !== c)
    update()
  }

  async function startHindsightChild(a: Active, id: number, hsPort: number, quiet: boolean): Promise<boolean> {
    const mem = a.memory!
    const pgPort = await port('postgres')
    if (id !== runId) return false
    ensureDir(layout.hindsightHome)
    ensureDir(layout.hindsightPg0)
    // Hindsight loads the first .env found walking up from its cwd, with override (hindsight_api/config.py:25-41);
    // without one here the walk reaches the user's home. An empty file stops it.
    const stop = assertBuiltinPath(join(layout.hindsightHome, '.env'), layout)
    if (!fs.existsSync(stop)) fs.writeFileSync(stop, '')
    const vars: Record<string, string> = {
      '{python}': join(mem.dir, mem.m.hindsight.python),
      '{port}': String(hsPort)
    }
    // No data-dir flag in hindsight-api 0.9.1 (hindsight_api/main.py:119-123): pg0's dir comes from PG0_HOME (env.ts).
    const argv = loopbackHindsightArgv(mem.m.hindsight.cmd.map((x) => x.replace(/\{python\}|\{port\}/g, (k) => vars[k])))
    // A pack that binds Hindsight beyond loopback is refused: no memory child (the core still starts).
    if (argv) {
      const [cmd, ...args] = argv
      const hs = supervised('hindsight', cmd, args, childEnv('hindsight', layout, process.env, readHindsightEnv(layout), { hindsightModels: hindsightModelDirs(mem.dir, mem.m), pg0Port: pgPort, quiet }), layout.hindsightHome,
        health(`http://127.0.0.1:${hsPort}${mem.m.hindsight.health}`))
      if (!(await startChild(hs, id))) return false
    } else console.error('Engine: the memory pack binds Hindsight beyond 127.0.0.1; not started')
    return true
  }

  /** The LLM bridge (nisso_memory/llm_bridge.py) as a child, before Hindsight: the engine child env (HERMES_HOME = the
   * engine home, so the engine's auxiliary client resolves the same auth as the agent), a fresh token every start (env only,
   * never argv) that also goes into hindsight.env with the bridge URL. Ready when `GET /v1/models` with the token is 200;
   * restarted with the same token when it dies. False when the run was superseded. */
  async function startBridge(a: Active, entry: { python: string; script: string }, id: number): Promise<boolean> {
    const bridgePort = await port('llmBridge')
    if (id !== runId) return false
    const token = randomBytes(32).toString('hex')
    writeHindsightBridgeEnv(layout, { port: bridgePort, token })
    // A forced Hindsight (a restore in nisso mode) too: never the main model by default for Hindsight's calls.
    bridgeOn = true
    pinAux()
    const env: NodeJS.ProcessEnv = { ...engineChildEnv(a), [LLM_BRIDGE_TOKEN_ENV]: token }
    const c = supervised(LLM_BRIDGE_CHILD, entry.python, ['-I', entry.script, 'bridge', '--port', String(bridgePort), '--max-concurrent', String(LLM_BRIDGE_MAX_CONCURRENT)], env, layout.home,
      health(`http://127.0.0.1:${bridgePort}/v1/models`, token))
    return startChild(c, id)
  }

  const find = (name: ChildName) => children.find((c) => c.name === name)

  const engine: BuiltinEngine = {
    mode: 'builtin',
    owned: true,
    home: () => layout.home,
    profileDir: (p) => (p && p !== 'default' ? join(layout.home, 'profiles', p) : layout.home),
    ensureProfilePlugins: (p) => {
      if (o.providerPluginsDir) ensureProviderPlugins(layout, o.providerPluginsDir, { profile: p })
    },
    baseUrl,
    async hindsight(profile = 'default') {
      // Review C: outside Hindsight mode no port is picked or persisted; Hindsight is not running, so a reader gets
      // the last known port (or 0) and an unreachable error rather than a fresh reservation.
      if (!memoryOn(active())) return { apiUrl: `http://127.0.0.1:${readEngineState(layout).ports.hindsight ?? 0}`, bankId: `${profile}-default` }
      return { apiUrl: `http://127.0.0.1:${await port('hindsight')}`, bankId: `${profile}-default` }
    },
    async ports() {
      const serve = await port('serve')
      return { serve, hindsight: memoryOn(active()) ? await port('hindsight') : null }
    },
    serveAuth,
    status: () => lastStatus,
    statusDetail: () => lastDetail,
    statusParams: () => ({ ...lastParams }),
    coreHealthy,
    servePid,
    serveStops: () => serveStops,
    onServe(cb) {
      events.on('serve', cb)
      return () => events.off('serve', cb)
    },
    on(_ev, cb) {
      events.on('status', cb)
      return () => events.off('status', cb)
    },
    start(opts = {}) {
      if (opts.hindsight === true && !active()?.memory) return Promise.reject(new LocalizedError('homebase.hindsightMissing'))
      // Re-review I2: a forced Hindsight joins the start in flight, then adds Hindsight if that run had none.
      if (starting) return opts.hindsight === true ? starting.then(() => engine.start(opts)) : starting
      if (base === 'running') {
        if (opts.hindsight !== true || find('hindsight')) return Promise.resolve()
        // A running engine without Hindsight (nisso mode): start Hindsight and its pg0 now, the rest keeps running.
        forceHindsight = true
        const id = runId
        inStart = true
        const p: Promise<void> = (async () => {
          await stopPostgres()
          if (id !== runId) return
          await startHindsight(active()!, id)
        })().finally(() => {
          if (starting !== p) return
          starting = null
          inStart = false
          update()
        })
        starting = p
        update()
        return p
      }
      noGateway = opts.gateway === false
      forceHindsight = opts.hindsight === true
      inStart = true
      const p: Promise<void> = doStart().finally(() => {
        // A stop (and a new start) may have replaced it meanwhile.
        if (starting !== p) return
        starting = null
        inStart = false
        update()
      })
      starting = p
      return p
    },
    async stop({ graceMs = DEFAULT_GRACE_MS } = {}) {
      runId++
      // The start in flight bails at its next check; a later start() must not join it.
      starting = null
      inStart = false
      // One deadline for the whole sequence, so a quit stop stays inside the app's quit backstop.
      const deadline = now() + graceMs
      // The bridge last: Hindsight may still finish an LLM call while it stops.
      const order: ChildName[] = ['gateway', 'serve', 'hindsight', LLM_BRIDGE_CHILD]
      const r = runner
      runner = null
      // Closed at once: what a bot still says while it stops waits on disk or fails, it never hangs on a half-stopped memory.
      const gateClosed = r?.close().catch(() => undefined)
      for (const name of order) {
        const c = find(name)
        if (c && name === 'serve') serveStops++
        if (c) await c.stop(Math.max(0, deadline - now()))
      }
      await gateClosed
      // A worker that lost our gateway may have started one of its own: nothing may hold the home after a stop.
      await stopStray(Math.max(2_000, deadline - now()))
      // pg0 daemonises postgres out of Hindsight's group (nisse kit R27): stopped explicitly once Hindsight is gone.
      await stopPostgres(Math.max(2_000, deadline - now()))
      for (const c of children) c.removeAllListeners('state')
      children = []
      bridgeOn = false
      gatewayGated = false
      setBase('stopped')
    },
    memoryHome: {
      async follow() {
        const a = active()
        if (base !== 'running' || !memoryOn(a) || !o.memoryHomeDir) return
        const st = readMemoryHome(o.memoryHomeDir)
        if (st && runner) return runner.follow()
        if (!st && !runner) return
        // From one machine to two, or back: the bots' port changes hands between Hindsight and the gate.
        const id = runId
        const old = runner
        runner = null
        await old?.close()
        await stopHindsightChild()
        if (id !== runId) return
        if (st) await startMemoryHome(a!, id)
        else await startHindsightChild(a!, id, await port('hindsight'), false)
      },
      async restartDatabase() {
        const a = active()
        if (base !== 'running' || !memoryOn(a)) return
        const id = runId
        if (runner) return runner.bounce(async () => void (await stopPostgres()))
        await stopHindsightChild()
        await stopPostgres()
        if (id === runId) await startHindsightChild(a!, id, await port('hindsight'), false)
      },
      status: () => (runner ? { ...runner.status(), waiting: runner.waiting() } : null),
      ports: async () => ({ gate: await port('hindsight'), postgres: await port('postgres'), peerGate: await port('peerGate'), peerPostgres: await port('peerPostgres') })
    },
    async restartBackend() {
      const serve = find('serve')
      if (!serve) return engine.start()
      const id = runId
      serveStops++
      await serve.stop()
      // Stopped meanwhile (quit, mode switch): do not bring serve back.
      if (id !== runId || base !== 'running') return
      await serve.start().catch(() => undefined)
    },
    async retry() {
      if (base !== 'running') return engine.start()
      for (const c of children) if (c.state() === 'degraded') c.retry()
    },
    async version(): Promise<EngineVersion> {
      const a = active()
      return { engine: a?.core.m.hermes.version ?? 'unknown', hindsight: a?.memory?.m.hindsight.version ?? null }
    },
    cliCommand() {
      const a = active()
      if (!a) return null
      ensureDir(layout.claudeConfigDir)
      policy(a)
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(engineChildEnv(a, { homeShim: false }))) if (typeof v === 'string') env[k] = v
      return { file: join(a.core.dir, a.core.m.hermes.entry), env, cwd: fs.existsSync(layout.home) ? layout.home : a.core.dir }
    },
    cli(args: string[], opts: { cwd?: string; homeShim?: boolean; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<CliResult> {
      const a = active()
      if (!a) return Promise.reject(new LocalizedError('engine.packInvalid'))
      const entry = join(a.core.dir, a.core.m.hermes.entry)
      let cwd = fs.existsSync(layout.home) ? layout.home : a.core.dir
      if (opts.cwd !== undefined) {
        try {
          ensureDir(opts.cwd)
        } catch (e) {
          return Promise.reject(e)
        }
        cwd = opts.cwd
      }
      try {
        ensureDir(layout.claudeConfigDir)
        policy(a)
        if (opts.homeShim) ensureDir(layout.homeShim)
      } catch (e) {
        return Promise.reject(e)
      }
      const env = { ...engineChildEnv(a, { homeShim: opts.homeShim === true }), ...opts.env }
      return new Promise((resolve) => {
        execFile(entry, args, { env, cwd, timeout: opts.timeoutMs ?? CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER },
          (err, stdout, stderr) => {
            const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
            // A command may have made a profile (create, rename, import): its config gets the login opt-out too (I1).
            if (fs.existsSync(layout.home)) {
              try {
                disableExternalLogins(layout)
              } catch (e) {
                console.error('Engine: could not turn off external logins after a CLI command', e)
              }
              pinAux()
              // A profile made by the command gets its Hindsight config before the next start (Hindsight mode only).
              if (memoryOn(a)) {
                const hs = readEngineState(layout).ports.hindsight
                if (hs !== null) {
                  try {
                    hindsightConfigs(hs)
                  } catch (e) {
                    console.error('Engine: could not write the Hindsight configs after a CLI command', e)
                  }
                }
              }
            }
            resolve({ code, stdout: String(stdout), stderr: String(stderr) })
          })
      })
    }
  }
  return engine
}
