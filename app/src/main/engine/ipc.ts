import fs from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { isMemoryBackend, type EngineInfo, type MemoryBackend, type Progress } from '../../shared/engine'
import { enginePostgresRunning } from './pg0'
import { gatewayActiveAgents, idleRestarter } from './idle-restart'
import { writeHindsightLlmFromMain } from './main-model'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { tMain } from '../i18n'
import type { InboxStore } from '../inbox/store'
import { defaultSelfTest, installPack } from './install'
import { DOWNLOAD_RETRY } from './download'
import { packFor, type EngineLock, type PackKind } from './lock'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import { ENGINE_RELEASE_PUBLIC_KEY } from './release-key'
import { engineFetch } from './test-build'
import type { Alone } from './upgrade'
import { readEngineState, writeEngineState } from './state'
import type { Engine, EngineVersion } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handlers = Record<string, (...args: any[]) => unknown>

export const ENGINE_ITEM_KEY = 'engine:degraded'
const KIND_ORDER: PackKind[] = ['core', 'memory', 'memory-local']

export interface EngineHandlerDeps {
  engine: Engine
  prefs: { setEngineMemory?(b: MemoryBackend): void; get?(): { engine: { memory: MemoryBackend } } }
  /** Nisso memory's embedder identity and pending rows for the default profile (the view adapter), or null. */
  embedderInfo?: () => { identity: string | null; pending: number } | null
  /** A chat turn is running (review I4: a restart waits for idle). The gateway's own turns are read from its state file. */
  chatBusy?: () => boolean
  /** Runs an update of the engine when nothing is in its way. */
  alone?: Alone
  /** Whether the engine's pg0 postgres still runs (default: its postmaster.pid, enginePostgresRunning). */
  pgRunning?: () => boolean
  layout: BuiltinLayout
  lock: EngineLock
  inbox: InboxStore
  fetch?: typeof fetch
  /** Restart the app (after the mode switch). */
  openPath: (p: string) => Promise<string>
  send: (ch: string, ...a: unknown[]) => void
  /** External engineRestart: what restartServer does after the kickstart (connection recheck). */
  afterRestart?: () => void
  install?: typeof installPack
  publicKey?: string | null
  platform?: { platform: string; arch: string }
  now?: () => number
  /** The app's THIRD_PARTY_NOTICES.txt (resources when packaged, app/build in dev). */
  noticesFile?: string
  /** Built-in: the manual upgrade retry (runEngineUpgrade with manual: true). */
  retryUpgrade?: () => Promise<void>
}

/** Engine IPC (`engine*`) plus the engine-down inbox item and the engineInfo push on every status change. */
export function engineHandlers(d: EngineHandlerDeps): Handlers {
  const { engine, layout, lock } = d
  const install = d.install ?? installPack
  const plat = d.platform ?? { platform: process.platform, arch: process.arch }
  const nowS = () => Math.floor((d.now ?? Date.now)() / 1000)
  let installing: Promise<void> | null = null
  /** The kinds the running install (and the ones queued behind it) will install. */
  const installingKinds = new Set<PackKind>()
  /** Bumped by a cancel: installs queued before it never start. */
  let cancelGen = 0
  let abort: AbortController | null = null
  let installError: string | null = null

  const builtinOnly = () => {
    if (engine.mode !== 'builtin') throw new LocalizedError('engine.notBuiltin')
  }

  /** The engine's own Hindsight data (pg0 dir, Hindsight home, its env) or its pack is on disk. */
  const hindsightData = (): boolean =>
    engine.mode === 'builtin' && ([layout.hindsightPg0, layout.hindsightHome, layout.hindsightEnv].some((p) => fs.existsSync(p)) || readEngineState(layout).memory.active !== null)
  const backend = (): MemoryBackend => d.prefs.get?.().engine.memory ?? 'nisso'

  async function info(): Promise<EngineInfo> {
    let version: EngineVersion | null = null
    try {
      version = await engine.version()
    } catch {
      version = null
    }
    const state = readEngineState(layout)
    const pinned = (k: PackKind) => packFor(lock, k, plat.platform, plat.arch)?.id ?? null
    return {
      mode: engine.mode,
      status: engine.status(),
      detail: engine.statusDetail(),
      detailParams: engine.statusParams?.() ?? {},
      version,
      memoryBackend: backend(),
      upgradeFailed: engine.mode === 'builtin' ? (state.upgradeFailed?.target ?? null) : null,
      corePack: { pinned: pinned('core'), installed: state.core.active, size: packFor(lock, 'core', plat.platform, plat.arch)?.size ?? null },
      memoryPack: { pinned: pinned('memory'), installed: state.memory.active, size: packFor(lock, 'memory', plat.platform, plat.arch)?.size ?? null },
      memoryLocalPack: { pinned: pinned('memory-local'), installed: state.memoryLocal.active, size: packFor(lock, 'memory-local', plat.platform, plat.arch)?.size ?? null },
      embedder: engine.mode === 'builtin' && backend() === 'nisso' ? (safe(() => d.embedderInfo?.() ?? null) ?? null) : null,
      hindsightData: hindsightData(),
      // Offered, never fetched on its own: semantic search is opt-in, and no embeddings API is used by default.
      localEmbedderOffered: engine.mode === 'builtin' && backend() === 'nisso',
      install: { running: installing !== null, error: installError }
    }
  }
  const safe = <T,>(fn: () => T): T | null => {
    try {
      return fn()
    } catch {
      return null
    }
  }
  const push = () => {
    void info()
      .then((i) => d.send(IPC.engineInfoChanged, i))
      .catch(() => undefined)
  }

  engine.on('status', (s) => {
    const code = engine.statusDetail()
    // The gateway gate is a known, deliberate state (cron and bots off until the isolation is proven), not an engine
    // failure: no P1 item or notification for it; engineInfo.detail carries it for the settings.
    if (s === 'degraded' && code !== 'engine.gatewayUnverified') {
      const summaryKey = `errors.${code ?? 'engine.childDegraded'}`
      const summaryParams = engine.statusParams?.() ?? {}
      d.inbox.upsertExternal({
        key: ENGINE_ITEM_KEY,
        kind: 'engine',
        title: tMain('inbox.title.engineDown', { lng: 'en' }),
        titleKey: 'inbox.title.engineDown',
        summary: tMain(summaryKey, { ...summaryParams, lng: 'en' }),
        summaryKey,
        summaryParams,
        who: 'engine',
        at: nowS()
      })
    } else if ((s === 'running' || s === 'degraded') && d.inbox.items().some((i) => i.key === ENGINE_ITEM_KEY)) {
      d.inbox.resolve(ENGINE_ITEM_KEY)
    }
    push()
  })

  async function runInstall(kinds: PackKind[]): Promise<void> {
    installError = null
    const ctl = new AbortController()
    abort = ctl
    push()
    try {
      for (const kind of KIND_ORDER.filter((k) => kinds.includes(k))) {
        const ref = packFor(lock, kind, plat.platform, plat.arch)
        if (!ref) throw new LocalizedError('engine.noPack')
        const run = () => install({
          layout,
          ref,
          kind,
          fetch: d.fetch ?? engineFetch(),
          publicKey: d.publicKey === undefined ? ENGINE_RELEASE_PUBLIC_KEY : d.publicKey,
          selfTest: defaultSelfTest,
          onProgress: (p: Progress) => d.send(IPC.engineProgress, p),
          signal: ctl.signal,
          retry: DOWNLOAD_RETRY
        })
        // A new core over the one in use is an update.
        const active = readEngineState(layout).core.active
        if (kind !== 'core' || !active || active === ref.id || !d.alone) await run()
        else if (!(await d.alone(run, ctl.signal))) throw new LocalizedError('engine.downloadFailed')
      }
    } catch (e) {
      // A cancel is not an error to show.
      installError = ctl.signal.aborted ? null : (decodeError(e)?.code ?? 'engine.downloadFailed')
      throw e
    } finally {
      if (abort === ctl) abort = null
    }
    // A missing engine starts once its core is in place (a running one picks a new pack up at the next start).
    if (engine.status() === 'missing' || engine.status() === 'stopped') void engine.start().catch(() => undefined)
    // Review I4: NISSO_MEMORY_LOCAL_DIR is read when the children start; a running engine in nisso mode restarts so the
    // local embedder takes effect now (the wizard and Settings both install through here).
    // It waits for an in-flight start and for no running turn (chat or gateway), so a pack landing mid-conversation
    // never kills a turn; not awaited, so the install itself is done now.
    else if (kinds.includes('memory-local') && backend() === 'nisso' && isUp()) void restart().catch((e) => console.error('Engine restart after install failed:', e instanceof Error ? e.message : e))
  }
  const isUp = (): boolean => engine.status() === 'running' || engine.status() === 'degraded' || engine.status() === 'starting'
  const restart = idleRestarter({ engine, busy: () => (d.chatBusy?.() ?? false) || (engine.mode === 'builtin' && gatewayActiveAgents(layout) > 0) })

  const handlers: Handlers = {
    [IPC.engineInfo]: () => info(),
    [IPC.engineInstall]: async (kinds: unknown) => {
      builtinOnly()
      const list = Array.isArray(kinds) ? kinds.filter((k): k is PackKind => (KIND_ORDER as unknown[]).includes(k)) : []
      // Review C: a call while an install runs joins it only when it asks for nothing more; otherwise its missing kinds
      // are queued behind the running one (never resolved "ok" with nothing installed).
      if (installing && list.every((k) => installingKinds.has(k))) return installing
      const prev = installing
      const missing = list.filter((k) => !installingKinds.has(k))
      for (const k of missing) installingKinds.add(k)
      const gen = cancelGen
      const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() => {
        if (gen !== cancelGen) throw new LocalizedError('engine.downloadFailed')
        return runInstall(missing)
      })
      const tracked: Promise<void> = run.finally(() => {
        if (installing === tracked) {
          installing = null
          installingKinds.clear()
        }
        push()
      })
      installing = tracked
      return tracked
    },
    [IPC.engineInstallCancel]: async () => {
      cancelGen++
      abort?.abort()
    },
    [IPC.engineRestart]: async () => {
      await engine.restartBackend()
      if (engine.mode === 'external') d.afterRestart?.()
    },
    [IPC.engineRetry]: async () => {
      builtinOnly()
      await engine.retry?.()
    },
    [IPC.engineOpenLogs]: async () => {
      builtinOnly()
      fs.mkdirSync(assertBuiltinPath(layout.logs, layout), { recursive: true })
      await d.openPath(layout.logs)
    },
    [IPC.engineNotices]: async () => {
      const read = (f: string): string | null => {
        try {
          return fs.readFileSync(f, 'utf8')
        } catch {
          return null
        }
      }
      const own = d.noticesFile ? read(d.noticesFile) : null
      const active = engine.mode === 'builtin' ? readEngineState(layout).core.active : null
      const pack = active ? read(join(layout.runtime(active), 'THIRD_PARTY_NOTICES')) : null
      if (own !== null && pack) return `${own.trimEnd()}\n\n${pack}`
      return own ?? pack ?? ''
    },
    [IPC.engineUpgradeRetry]: async () => {
      builtinOnly()
      await d.retryUpgrade?.()
      push()
    },
    [IPC.engineSetMemory]: async (b: unknown) => {
      builtinOnly()
      if (!isMemoryBackend(b) || !d.prefs.setEngineMemory) throw new LocalizedError('engine.invalidMemory')
      const st = readEngineState(layout)
      // Hindsight is downloaded only now, when it is chosen; a failed or cancelled install leaves the choice as it was.
      if (b === 'hindsight' && !st.memory.active) await handlers[IPC.engineInstall](st.core.active ? ['memory'] : ['core', 'memory'])
      // Review I3: Hindsight's LLM from the current main provider and key (its cheapest model), written on every switch
      // to Hindsight, so a deleted hindsight.env (Delete Hindsight data) or a changed main provider is fixed here.
      if (b === 'hindsight') writeHindsightLlmFromMain(layout)
      const prev = backend()
      d.prefs.setEngineMemory(b)
      push()
      // No migration (spec §3.7): only the selection changes. The engine restarts so Hindsight starts or stops and
      // the managed policy names the new provider.
      if (prev !== b && isUp()) await restart()
    },
    [IPC.engineDeleteHindsightData]: async () => {
      builtinOnly()
      if (backend() === 'hindsight') throw new LocalizedError('engine.hindsightActive')
      if (installing) throw new LocalizedError('engine.installBusy')
      // Review minor: never delete a live database (a move's restore, or a postgres a stop did not reach).
      if ((d.pgRunning ?? (() => enginePostgresRunning(layout)))()) throw new LocalizedError('engine.hindsightPgRunning')
      for (const p of [layout.hindsightPg0, layout.hindsightHome, layout.hindsightEnv]) fs.rmSync(assertBuiltinPath(p, layout), { recursive: true, force: true })
      const st = readEngineState(layout)
      if (st.memory.active) {
        fs.rmSync(assertBuiltinPath(layout.runtime(st.memory.active), layout), { recursive: true, force: true })
        writeEngineState(layout, { ...readEngineState(layout), memory: { active: null } })
      }
      push()
    }
  }
  return handlers
}
