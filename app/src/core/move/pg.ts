import { SERVER_ENV } from '../../shared/legacy-names'
import fs from 'node:fs'
import { join } from 'node:path'
import type { BuiltinLayout } from '../../main/engine/paths'
import type { EngineState } from '../../main/engine/state'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'

/** pg0's dump and restore (custom format, no owner), always on 127.0.0.1. */
export interface PgTools {
  dump(o: { port: number; db: string; out: string }): Promise<void>
  restore(o: { port: number; db: string; file: string }): Promise<void>
}

const PG_HOST = '127.0.0.1'
const MAX_DEPTH = 6

/** The first `<dir>/bin/<tool>` under `root` (breadth-first, a few levels deep). */
function findTool(root: string, tool: string): string | null {
  let level = [root]
  for (let depth = 0; depth <= MAX_DEPTH && level.length; depth++) {
    const next: string[] = []
    for (const d of level) {
      const candidate = join(d, 'bin', tool)
      if (fs.existsSync(candidate)) return candidate
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) next.push(join(d, e.name))
      } catch {
        /* unreadable: skip */
      }
    }
    level = next
  }
  return null
}

/** pg_dump / pg_restore from the active memory pack's runtime dir. */
export function pgToolsFromPack(layout: BuiltinLayout, state: EngineState, exec: Exec): PgTools {
  const pack = state.memory.active
  const root = pack ? layout.runtime(pack) : null
  const pgDump = root ? findTool(root, 'pg_dump') : null
  const pgRestore = root ? findTool(root, 'pg_restore') : null
  if (!pgDump || !pgRestore) throw new LocalizedError('homebase.pgToolsMissing')
  const run = async (file: string, args: string[]) => {
    const r = await exec(file, args)
    if (r.code !== 0) throw new Error(`${file.split('/').pop()} failed (${r.code}): ${r.stderr.trim()}`)
  }
  return {
    dump: (o) => run(pgDump, ['-h', PG_HOST, '-p', String(o.port), '-Fc', '--no-owner', '-f', o.out, o.db]),
    restore: (o) => run(pgRestore, ['-h', PG_HOST, '-p', String(o.port), '--no-owner', '--clean', '--if-exists', '-d', o.db, o.file])
  }
}

/**
 * pg0's port, from the running cluster's own `postmaster.pid` (line 4) under Hindsight's pg0 dir (I5: the engine's
 * pg0, not an env var nobody sets); `SERVER_ENV.PG_PORT` only as a fallback. The database defaults to `hindsight`.
 */
export function pg0Conn(pg0Dir: string, env: NodeJS.ProcessEnv = {}): { port: number; db: string } {
  const db = env[SERVER_ENV.PG_DB] || 'hindsight'
  let level = [pg0Dir]
  for (let depth = 0; depth <= 4 && level.length; depth++) {
    const next: string[] = []
    for (const d of level) {
      try {
        const port = Number(fs.readFileSync(join(d, 'postmaster.pid'), 'utf8').split('\n')[3]?.trim())
        if (Number.isInteger(port) && port > 0 && port < 65536) return { port, db }
      } catch {
        /* not here */
      }
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) next.push(join(d, e.name))
      } catch {
        /* unreadable: skip */
      }
    }
    level = next
  }
  const port = Number(env[SERVER_ENV.PG_PORT])
  if (!Number.isInteger(port) || port <= 0) throw new LocalizedError('homebase.pgToolsMissing')
  return { port, db }
}
