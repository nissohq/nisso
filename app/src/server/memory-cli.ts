import fs from 'node:fs'
import { join } from 'node:path'
import { nodeExec } from '../core/exec'
import { END_CALLS, memoryEnd, type MemoryEnd } from '../core/memhome/end'
import { GATE_STATUS_PATH } from '../core/memhome/gate'
import { Outbox } from '../core/memhome/outbox'
import { memoryPg } from '../core/memhome/pg'
import { modelAnswers } from '../core/memhome/model'
import { outboxDir } from '../core/memhome/runner'
import { StateFile } from '../main/state-file'
import { Prefs } from '../main/prefs'
import { readMemoryHome, removeMemoryHome, writeMemoryHome, type MemoryHome } from '../core/memhome/state'
import { VPS_PORTS } from '../core/vps/units'
import { builtinLayout } from '../main/engine/paths'
import { memoryPacks } from './memory-daemon'

const APPLY_MS = 6 * 60_000

/** The VPS's own end of the memory (`brain-cli memory call …`, as the VPS user): the service follows what it writes. */
export function vpsMemoryEnd(dataDir: string, o: { packDir?: string; ports?: typeof VPS_PORTS } = {}): MemoryEnd {
  const layout = builtinLayout(dataDir)
  const ports = o.ports ?? VPS_PORTS
  const pg = memoryPg({ pg0Dir: layout.hindsightPg0, exec: nodeExec() })
  const gate = `http://127.0.0.1:${ports.hindsight}${GATE_STATUS_PATH}`
  return memoryEnd(pg, {
    peerPostgres: async () => ports.peerPostgres,
    modelWorks: () => modelAnswers(layout),
    async info() {
      const fsStat = fs.statfsSync(dataDir)
      return {
        state: readMemoryHome(dataDir),
        version: memoryPacks(undefined, o.packDir).memory.m.hindsight.version,
        schema: await pg.schema().catch(() => null),
        waiting: new Outbox(outboxDir(layout)).size(),
        freeBytes: fsStat.bavail * fsStat.bsize,
        databaseBytes: Number(await pg.sql('select pg_database_size(current_database())').catch(() => '0'))
      }
    },
    async configure() {
      // The service sets it at every start.
      for (let i = 0; i < 120; i++) {
        if ((await pg.sql(`select current_setting('wal_level')`).catch(() => '')) === 'logical') return
        await new Promise((r) => setTimeout(r, 1_000))
      }
      throw new Error('the memory service is not running')
    },
    async apply(s: MemoryHome | null) {
      if (s) writeMemoryHome(dataDir, s)
      else removeMemoryHome(dataDir)
      if (!s) return
      const end = Date.now() + APPLY_MS
      while (Date.now() < end) {
        try {
          const a = (await (await fetch(gate, { signal: AbortSignal.timeout(5_000) })).json()) as { applied?: unknown }
          if (JSON.stringify(a.applied) === JSON.stringify(readMemoryHome(dataDir))) return
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 500))
      }
      throw new Error('the memory service did not follow in time')
    }
  })
}

/** `memory <op>`: null for an unknown one. */
export async function memoryCommand(o: { dataDir: string; stdin: () => Promise<string>; packDir?: string }, op: string, args: string[]): Promise<{ value: unknown } | null> {
  const end = vpsMemoryEnd(o.dataDir, { packDir: o.packDir })
  if (op === 'call') {
    const name = END_CALLS.find((n) => n === args[0])
    if (!name || args.length !== 1) return null
    const raw = (await o.stdin()).trim()
    const fn = end[name] as (a?: unknown) => Promise<unknown>
    return { value: (await fn(raw ? (JSON.parse(raw) as unknown) : undefined)) ?? null }
  }
  // Before the VPS's bots run with Hindsight for the first time: what they say waits for the home, their reads go there.
  if (op === 'expect-copy' && !args.length) {
    new Prefs(new StateFile(join(o.dataDir, 'prefs.json')), { backupDir: join(o.dataDir, 'backups') }).setEngineMemory('hindsight')
    if (!readMemoryHome(o.dataDir)) writeMemoryHome(o.dataDir, { version: 1, epoch: 1, self: 'vps', home: 'mac', copying: true, hold: false })
    return { value: readMemoryHome(o.dataDir) }
  }
  // Where the Mac's dump lands and leaves: the VPS user's own dir, never /tmp.
  if (op === 'drop-dir' && !args.length) {
    const dir = join(builtinLayout(o.dataDir).root, 'hindsight', 'copy')
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    return { value: { dir } }
  }
  return null
}
