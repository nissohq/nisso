import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { nodeExec, type Exec } from '../core/exec'
import { ownPostgres } from '../core/memhome/postgres'
import { MemoryRunner } from '../core/memhome/runner'
import { memoryHomeFile, readMemoryHome } from '../core/memhome/state'
import { VPS_PATHS, VPS_PORTS } from '../core/vps/units'
import { pinMemoryAuxModels, profileNames, readHindsightEnv, writeHindsightBridgeEnv, writeHindsightConfig } from '../main/engine/builtin-config'
import { childEnv, hindsightModelDirs } from '../main/engine/env'
import { LLM_BRIDGE_CHILD, LLM_BRIDGE_MAX_CONCURRENT, LLM_BRIDGE_TOKEN_ENV } from '../main/engine/llm-bridge'
import { llmBridgeEntry, readPackManifest, type PackManifest } from '../main/engine/pack-manifest'
import { builtinLayout, type BuiltinLayout } from '../main/engine/paths'
import { Supervised, type ChildName } from '../main/engine/supervisor'
import { LocalizedError } from '../shared/i18n/errors'

export interface MemoryPacks {
  core: { dir: string; m: PackManifest }
  memory: { dir: string; m: PackManifest & { hindsight: NonNullable<PackManifest['hindsight']> } }
}

/** The server pack's core and the memory pack beside it (core/vps/memory-pack.ts). */
export function memoryPacks(enginePack: string = VPS_PATHS.enginePack, dir: string = VPS_PATHS.memoryPack): MemoryPacks {
  const m = readPackManifest(dir)
  if (!m.hindsight) throw new LocalizedError('engine.packInvalid')
  return { core: { dir: enginePack, m: readPackManifest(enginePack) }, memory: { dir, m: m as MemoryPacks['memory']['m'] } }
}

/**
 * A search on a small server's processor. Measured on 4 shared cores with 180,000 memories: 45-55 s with Hindsight's own
 * numbers (300 candidates read by the reranker at 9 a second; 200 neighbours per entity, 14-20 s), 6-7 s with these.
 * hindsight.env wins over them.
 */
export const SMALL_SERVER: Readonly<Record<string, string>> = {
  HINDSIGHT_API_RERANKER_MAX_CANDIDATES: '40',
  HINDSIGHT_API_LINK_EXPANSION_PER_ENTITY_LIMIT: '20'
}

const POLL_MS = 1_000
const START_MS = 5 * 60_000
/** Above the bridge's own time for a start: Hindsight opens a big database in it. */
const QUIET_KILL_MS = 30_000

const ok = async (url: string, token?: string): Promise<boolean> => {
  try {
    return (await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(5_000) })).status === 200
  } catch {
    return false
  }
}

/** This machine's Postgres (core/memhome/postgres.ts), from the memory pack. */
export const vpsPostgres = (o: { layout: BuiltinLayout; packs: MemoryPacks; exec: Exec; port?: number }): ReturnType<typeof ownPostgres> =>
  ownPostgres({ layout: o.layout, packDir: o.packs.memory.dir, python: o.packs.memory.m.hindsight.python, exec: o.exec, port: o.port ?? VPS_PORTS.memoryPostgres })

export interface MemoryDaemon {
  stop(): Promise<void>
}

/**
 * The VPS's memory service (`<appId>-hindsight.service`): Postgres, the model bridge, Hindsight and, once the memory is on
 * two machines, the gate. Follows memory-home.json, which the Mac's steps write (`brain-cli memory call apply`).
 */
export async function runMemoryDaemon(o: { dataDir: string; packs?: MemoryPacks; exec?: Exec; ports?: typeof VPS_PORTS }): Promise<MemoryDaemon> {
  const layout = builtinLayout(o.dataDir)
  const packs = o.packs ?? memoryPacks()
  const ports = o.ports ?? VPS_PORTS
  for (const d of [layout.home, layout.logs, layout.hindsightHome, layout.hindsightPg0]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  // As on the Mac (builtin.ts): stops Hindsight's walk for an .env above it.
  const env = join(layout.hindsightHome, '.env')
  if (!fs.existsSync(env)) fs.writeFileSync(env, '')

  const pg = vpsPostgres({ layout, packs, exec: o.exec ?? nodeExec(), port: ports.memoryPostgres })
  await pg.start()
  if (await pg.configure()) {
    await pg.stop()
    await pg.start()
  }

  const child = (name: ChildName, cmd: string, args: string[], cenv: NodeJS.ProcessEnv, cwd: string, health: () => Promise<boolean>): Supervised =>
    new Supervised({ name, cmd, args, env: cenv, cwd, logFile: join(layout.logs, `${name}.log`), health, startTimeoutMs: START_MS })

  // The model that works on the memory: the bots' own login, through the core pack's bridge.
  let bridge: Supervised | null = null
  const entry = llmBridgeEntry(packs.core.dir, packs.core.m)
  if (entry) {
    const token = randomBytes(32).toString('hex')
    writeHindsightBridgeEnv(layout, { port: ports.memoryBridge, token })
    try {
      pinMemoryAuxModels(layout, { enabled: false, hindsight: true })
    } catch (e) {
      console.error('Memory: could not pin its model:', e instanceof Error ? e.message : e)
    }
    bridge = child(LLM_BRIDGE_CHILD, entry.python, ['-I', entry.script, 'bridge', '--port', String(ports.memoryBridge), '--max-concurrent', String(LLM_BRIDGE_MAX_CONCURRENT)], { ...childEnv('engine', layout), [LLM_BRIDGE_TOKEN_ENV]: token }, layout.home, () => ok(`http://127.0.0.1:${ports.memoryBridge}/v1/models`, token))
    // A copy answers without it, and it is tried again by itself.
    await bridge.start().catch((e) => console.error('Memory: the model bridge did not start:', e instanceof Error ? e.message : e))
  }

  let hindsight: Supervised | null = null
  const startHindsight = async (port: number, quiet: boolean): Promise<void> => {
    // Never two: one that is still trying to start would go on with the settings of another moment.
    await stopHindsight()
    const c = pg.conn()
    const hs = packs.memory.m.hindsight
    const vars: Record<string, string> = { '{python}': join(packs.memory.dir, hs.python), '{port}': String(port) }
    const [cmd, ...args] = hs.cmd.map((x) => x.replace(/\{python\}|\{port\}/g, (k) => vars[k]))
    const databaseUrl = `postgresql://${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}@127.0.0.1:${c.port}/${encodeURIComponent(c.db)}`
    hindsight = child('hindsight', cmd, args, childEnv('hindsight', layout, process.env, { ...SMALL_SERVER, ...readHindsightEnv(layout) }, { hindsightModels: hindsightModelDirs(packs.memory.dir, packs.memory.m), databaseUrl, quiet }), layout.hindsightHome, () => ok(`http://127.0.0.1:${port}${hs.health}`))
    try {
      await hindsight.start()
    } catch (e) {
      await stopHindsight()
      throw e
    }
  }
  const stopHindsight = async (): Promise<void> => {
    const h = hindsight
    hindsight = null
    await h?.stop(QUIET_KILL_MS)
  }

  /** The bots' own files say where their memory answers: here, whatever the Mac's say. */
  const botConfigs = (): void => {
    for (const p of ['default', ...profileNames(layout)]) {
      try {
        writeHindsightConfig(layout, ports.hindsight, p)
      } catch (e) {
        console.error(`Memory: ${p} could not be told the address:`, e instanceof Error ? e.message : e)
      }
    }
  }

  let runner: MemoryRunner | null = null
  let alone = false
  let seen = ''
  let stopped = false
  const step = async (): Promise<void> => {
    if (!readMemoryHome(o.dataDir)) {
      if (runner) {
        await runner.close()
        runner = null
        await stopHindsight()
      }
      if (!alone) await startHindsight(ports.hindsight, false)
      alone = true
      return
    }
    if (alone) await stopHindsight()
    alone = false
    runner ??= new MemoryRunner({
      dataDir: o.dataDir,
      layout,
      gatePort: ports.hindsight,
      local: () => `http://127.0.0.1:${ports.memoryInner}`,
      peer: () => `http://127.0.0.1:${ports.peerGate}`,
      start: (quiet) => startHindsight(ports.memoryInner, quiet),
      stop: stopHindsight
    })
    await runner.follow()
  }

  let profiles = ''
  const loop = async (): Promise<void> => {
    while (!stopped) {
      let now = 'none'
      try {
        const s = fs.statSync(memoryHomeFile(o.dataDir))
        now = `${s.mtimeMs}:${s.ino}`
      } catch {
        /* no file: one machine */
      }
      if (now !== seen) {
        try {
          await step()
          seen = now
        } catch (e) {
          console.error('Memory:', e instanceof Error ? e.message : e)
        }
      }
      // A bot that has just come over in the sync.
      const names = profileNames(layout).join('\n')
      if (names !== profiles || !fs.existsSync(join(layout.home, 'hindsight', 'config.json'))) {
        botConfigs()
        profiles = names
      }
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
  }
  botConfigs()
  const running = loop()

  return {
    async stop() {
      stopped = true
      await runner?.close()
      await stopHindsight()
      await bridge?.stop()
      await running
      await pg.stop()
    }
  }
}
