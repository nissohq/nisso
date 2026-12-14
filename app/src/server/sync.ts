import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import fs from 'node:fs'
import { join, sep } from 'node:path'
import { nodeExec } from '../core/exec'
import { machineId } from '../core/homebase/machine-id'
import { gateConfigs } from '../core/sync/gateway'
import { openHubStore, SYNC_DIR } from '../core/sync/hub-store'
import { hubMacId, writeHubPair } from '../core/sync/pair'
import { applySeed, collectSeed, readSeedManifest, type SeedCounts } from '../core/sync/seed'
import { listProfiles } from '../main/vault/service'
import { coreRunCli } from '../main/memory/sink'
import { nissoMoveTools } from '../core/move/nisso'
import { systemdEngine } from '../core/vps/systemd-engine'
import { VPS_PATHS } from '../core/vps/units'
import { nissoProfileHome } from '../core/move/nisso'
import { builtinLayout } from '../main/engine/paths'
import { serverHost } from './host'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** `hermes profile create <name>` through the brain's engine (the VPS's systemd engine, or the built-in one in dev). */
async function engineCreateProfile(dataDir: string, env: NodeJS.ProcessEnv, name: string): Promise<void> {
  const layout = builtinLayout(dataDir)
  const engine =
    env[SERVER_ENV.ENGINE] === 'systemd'
      ? systemdEngine({ layout, exec: nodeExec(), appId: env[SERVER_ENV.APP_ID] || VPS_USER, packDir: VPS_PATHS.enginePack })
      : (await import('../main/engine/builtin')).createBuiltinEngine({ layout, memoryBackend: () => 'nisso' })
  const r = await engine.cli(['profile', 'create', name, '--no-alias', '--no-credentials'])
  if (r.code !== 0) throw new Error(`profile create ${name} failed (${r.code})`)
}

/**
 * `brain-cli sync …` (the Mac's SSH steps when it adds a VPS, spec 2026-12-12 §13.1):
 * - `pair`: stores the sync token's hash and the sealed sync key (stdin JSON; never argv);
 * - `seed <dir>`: lays down the Mac's bots from a seed dir inside the brain's data dir, records the Mac as the owner
 *   of every messaging platform it runs (§13.1 step 3) and switches those off in the VPS's configs before its gateway
 *   ever starts. Prints the counts for the Mac's check.
 */
/**
 * Does this VPS already hold bots (a reinstall, §13.1 last paragraph)? A fresh install has no profile dirs and no
 * SOUL.md, memories or own skills for the main bot.
 */
export function probeHome(home: string): { hasData: boolean; bots: number } {
  const profiles = listProfiles(join(home, 'profiles'))
  const own = profiles.filter((p) => p !== 'default')
  const nonEmpty = (f: string): boolean => {
    try {
      return fs.statSync(join(home, f)).size > 0
    } catch {
      return false
    }
  }
  const main = nonEmpty('SOUL.md') || nonEmpty('memories/MEMORY.md') || nonEmpty('memories/USER.md')
  return { hasData: own.length > 0 || main, bots: own.length + (main ? 1 : 0) }
}

export async function syncCommand(
  o: {
    dataDir: string
    env: NodeJS.ProcessEnv
    stdin: () => Promise<string>
    seedDeps?: { createProfile?: (name: string) => Promise<void>; snapshot?: (home: string, out: string) => Promise<void> }
  },
  sub: string,
  args: string[]
): Promise<unknown | null> {
  if (sub === 'pair' && !args.length) {
    const p = JSON.parse(await o.stdin()) as { macId?: unknown; token?: unknown; key?: unknown }
    if (typeof p.macId !== 'string' || !UUID.test(p.macId) || typeof p.token !== 'string' || typeof p.key !== 'string') throw new Error('sync pair: bad input')
    writeHubPair(o.dataDir, serverHost(o.dataDir).secretBox, { macId: p.macId, token: p.token, key: p.key })
    return { hub: machineId(o.dataDir) }
  }
  if (sub === 'probe' && !args.length) return probeHome(builtinLayout(o.dataDir).home)
  // §13.1 reinstall, "keep the VPS's bots": the VPS's shared set, for the Mac to lay down (the reverse seed).
  if (sub === 'collect' && args.length === 1) {
    const real = fs.realpathSync(args[0])
    if (!real.startsWith(fs.realpathSync(o.dataDir) + sep)) throw new Error('sync collect: the dir must be inside the data dir')
    const home = builtinLayout(o.dataDir).home
    const systemd = o.env[SERVER_ENV.ENGINE] === 'systemd'
    const snapshot =
      o.seedDeps?.snapshot ?? nissoMoveTools(coreRunCli(builtinLayout(o.dataDir), 300_000, systemd ? { packDir: VPS_PATHS.enginePack } : {})).snapshot
    const m = await collectSeed({ home, profiles: listProfiles(join(home, 'profiles')), out: real, snapshot, nissoMemory: true, gateways: [] })
    return { bots: m.bots.length }
  }
  if (sub === 'seed' && args.length === 1) {
    const macId = hubMacId(o.dataDir)
    if (!macId) throw new Error('sync seed: not paired')
    const real = fs.realpathSync(args[0])
    if (!real.startsWith(fs.realpathSync(o.dataDir) + sep)) throw new Error('sync seed: the dir must be inside the data dir')
    const home = builtinLayout(o.dataDir).home
    const createProfile = o.seedDeps?.createProfile ?? ((name: string) => engineCreateProfile(o.dataDir, o.env, name))
    const counts: SeedCounts = await applySeed({ dir: real, home, backupDir: join(o.dataDir, SYNC_DIR, `seed-backup-${Date.now()}`), createProfile })
    const m = readSeedManifest(real)
    const store = openHubStore(o.dataDir)
    try {
      for (const g of m.gateways) store.claim(g.profile, g.platform, macId)
      const homes = m.bots.map((b) => ({ profile: b.name, home: nissoProfileHome(home, b.name) }))
      gateConfigs(homes, store.owners(), machineId(o.dataDir))
    } finally {
      store.close()
    }
    fs.rmSync(real, { recursive: true, force: true })
    return { counts, skipped: m.bots.flatMap((b) => b.skipped.map((s) => `${b.name}/${s}`)) }
  }
  return null
}
