import { providerPluginsDir } from './provider-plugins'
import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import { join } from 'node:path'
import { createBuiltinEngine } from '../main/engine/builtin'
import { serveTokenStore } from '../main/engine/create'
import { setCurrentEngine } from '../main/engine/current'
import { builtinLayout } from '../main/engine/paths'
import { memoryPackActiveIn, readEngineState } from '../main/engine/state'
import { HindsightClient } from '../main/hindsight/client'
import { Prefs } from '../main/prefs'
import { StateFile } from '../main/state-file'
import { nodeExec } from '../core/exec'
import type { Exec } from '../core/exec'
import { countAll, fileCounterSources } from '../core/move/counters'
import { localSide, type LocalMoveSide } from '../core/move/local-side'
import { pg0Conn, pgToolsFromPack } from '../core/move/pg'
import { systemdEngine } from '../core/vps/systemd-engine'
import { engineSystemctl, VPS_PATHS } from '../core/vps/units'
import type { Engine } from '../main/engine/types'
import { createCoreServices, type CoreServices } from '../core/services'
import { serverHost } from './host'
import { coreRunCli } from '../main/memory/sink'
import { diskMemoryBackend, nissoMoveTools } from '../core/move/nisso'

/**
 * The `brain-cli move …` side over `<data>`. On the VPS (`SERVER_ENV.ENGINE=systemd`, from the brain's env file
 * via the wrapper) the engine is the systemd one and the brain hooks are the brain unit (C2): pause stops it, resume and
 * go-live restart it (its ExecCondition then reads the new home.json, I8b), go-guest stops it. Elsewhere the built-in
 * engine, with no-op hooks. pg0's port comes from pg0 itself (I5).
 */
export function defaultMoveSide(dataDir: string, env: NodeJS.ProcessEnv, o: { exec?: Exec } = {}): LocalMoveSide {
  const host = serverHost(dataDir)
  const layout = builtinLayout(dataDir)
  const prefs = new Prefs(new StateFile(join(dataDir, 'prefs.json')), { backupDir: join(dataDir, 'backups'), memoryPackActive: () => memoryPackActiveIn(layout) })
  const exec = o.exec ?? nodeExec()
  const systemd = env[SERVER_ENV.ENGINE] === 'systemd'
  const appId = env[SERVER_ENV.APP_ID] || VPS_USER
  const engine: Engine = systemd
    ? systemdEngine({ layout, exec, appId, memoryBackend: () => prefs.get().engine.memory, packDir: VPS_PATHS.enginePack, providerPluginsDir: providerPluginsDir() })
    : createBuiltinEngine({
        layout,
        memoryBackend: () => prefs.get().engine.memory,
        tokenStore: serveTokenStore(layout, { encrypt: (s) => host.secretBox.seal(s), decrypt: (b) => host.secretBox.open(b) })
      })
  setCurrentEngine(engine)
  let core: CoreServices | null = null
  const getCore = async (): Promise<CoreServices> =>
    (core ??= createCoreServices({ host, engine, baseUrl: await engine.baseUrl(), tokenFile: join(dataDir, 'tokens.bin'), isRendererAttentive: () => false, prefs }))
  const hs = new HindsightClient()
  const noop = () => undefined
  const brainUnit = async (argv: string[]) => {
    const r = await exec('sudo', ['-n', ...argv])
    if (r.code !== 0) console.error(`${argv.join(' ')} failed (${r.code})`)
  }
  const cmd = systemd ? engineSystemctl(appId) : null
  const backend = diskMemoryBackend(join(dataDir, 'prefs.json'), () => prefs.get().engine.memory)
  const nisso = nissoMoveTools(coreRunCli(layout, 300_000, systemd ? { packDir: VPS_PATHS.enginePack } : {}))
  // The hooks are sync in the side's contract; the systemctl calls finish before the CLI process exits.
  const pendingCalls: Promise<void>[] = []
  const brain = cmd
    ? {
        stopTimers: () => void pendingCalls.push(brainUnit(cmd.stopBrain)),
        startTimers: () => void pendingCalls.push(brainUnit(cmd.restartBrain)),
        setReadOnly: noop
      }
    : { stopTimers: noop, startTimers: noop, setReadOnly: noop }
  const side = localSide({
    engine,
    userData: dataDir,
    brain,
    pg: {
      dump: (o) => pgToolsFromPack(layout, readEngineState(layout), exec).dump(o),
      restore: (o) => pgToolsFromPack(layout, readEngineState(layout), exec).restore(o)
    },
    pgConn: () => pg0Conn(layout.hindsightPg0, env),
    tar: exec,
    memory: { backend, snapshot: nisso.snapshot },
    ...(systemd ? { packDir: VPS_PATHS.enginePack } : {}),
    counters: async () => {
      const c = await getCore()
      return countAll({
        http: c.http,
        hindsight: { bankIds: async () => (backend() === 'hindsight' ? (await hs.banks()).banks.map((b) => b.id) : []), count: async (b) => (await hs.stats(b)).memories },
        ...fileCounterSources(dataDir),
        home: engine.home(),
        nisso: { count: nisso.count }
      })
    },
    probes: {
      chat: async () => (await (await getCore()).connection.getState()).server === 'up',
      hindsight: async () => {
        try {
          await hs.banks()
          return true
        } catch {
          return false
        }
      }
    }
  })
  const settle = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    const r = await fn(...a)
    await Promise.all(pendingCalls.splice(0))
    return r
  }
  return { ...side, pause: settle(side.pause), resume: settle(side.resume), goLive: settle(side.goLive), goGuest: settle(side.goGuest) }
}
