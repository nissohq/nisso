import fs from 'node:fs'
import { isMemoryProfile } from '../../shared/memory-view'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NissoCliMissing, type RunCli } from '../../main/memory/sink'
import { LocalizedError } from '../../shared/i18n/errors'
import type { MemoryBackend } from '../../shared/engine'

/** The backup's dir of Nisso memory snapshots: `nisso-memory/<profile>.db` (`default` = the engine home itself). */
export const NISSO_BACKUP_DIR = 'nisso-memory'

/** `<home>/nisso_memory/memory.db`, the plugin's store path (store.db_path). */
export const nissoDb = (home: string): string => join(home, 'nisso_memory', 'memory.db')

/** A profile's engine home: the engine home for `default`, else `<home>/profiles/<p>`. */
export function nissoProfileHome(home: string, profile: string): string {
  if (!isMemoryProfile(profile)) throw new Error(`bad profile name: ${profile}`)
  return profile === 'default' ? home : join(home, 'profiles', profile)
}

/** Every profile home under the engine home that holds a Nisso memory database. */
export function nissoHomes(home: string): { profile: string; home: string }[] {
  const out: { profile: string; home: string }[] = []
  if (fs.existsSync(nissoDb(home))) out.push({ profile: 'default', home })
  let names: string[] = []
  try {
    names = fs.readdirSync(join(home, 'profiles'))
  } catch {
    /* no profiles */
  }
  for (const p of names.sort()) {
    if (p === 'default' || !isMemoryProfile(p)) continue
    const h = join(home, 'profiles', p)
    if (fs.existsSync(nissoDb(h))) out.push({ profile: p, home: h })
  }
  return out
}

const answer = (stdout: string): Record<string, unknown> => {
  try {
    return JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>
  } catch {
    return {}
  }
}

const profileOf = (home: string): string => {
  const m = /\/profiles\/([^/]+)$/.exec(home)
  return m ? m[1] : 'default'
}

/**
 * Without the plugin's CLI (a core that does not bundle nisso_memory): the same consistent copy through node:sqlite.
 * `VACUUM INTO` in one read transaction is a checkpointed, self-contained file even while a writer holds the WAL.
 */
export function sqliteSnapshot(home: string, out: string): void {
  if (fs.existsSync(out)) throw new Error('refusing to overwrite an existing file')
  fs.mkdirSync(join(out, '..'), { recursive: true })
  const db = new DatabaseSync(nissoDb(home), { readOnly: true })
  try {
    db.prepare('VACUUM INTO ?').run(out)
  } finally {
    db.close()
  }
}

/** Live (not retracted) rows, read-only through node:sqlite. */
export function sqliteLiveCount(home: string): number {
  const db = new DatabaseSync(nissoDb(home), { readOnly: true })
  try {
    return Number((db.prepare('SELECT count(*) AS n FROM memories WHERE retracted_at IS NULL').get() as { n: number }).n)
  } finally {
    db.close()
  }
}

/**
 * The move's two calls into nisso_memory's CLI: a consistent `snapshot` (VACUUM INTO) and the `stats` live count.
 * Without the CLI (NissoCliMissing) both fall back to node:sqlite; a snapshot that fails either way stops the move
 * with `homebase.nissoSnapshot` (never a silent gap in the backup).
 */
export function nissoMoveTools(run: RunCli): { snapshot(home: string, out: string): Promise<void>; count(home: string): Promise<number> } {
  return {
    async snapshot(home, out) {
      try {
        const r = await run(['snapshot', '--home', home, '--out', out], '')
        const a = answer(r.stdout)
        if (a.ok === true) return
        throw new Error(`nisso snapshot failed: ${typeof a.error === 'string' ? a.error : `exit ${r.code}`}`)
      } catch (e) {
        if (!(e instanceof NissoCliMissing)) {
          console.error('[move] nisso snapshot:', e instanceof Error ? e.message : e)
          throw new LocalizedError('homebase.nissoSnapshot', { profile: profileOf(home) })
        }
      }
      try {
        sqliteSnapshot(home, out)
      } catch (e) {
        console.error('[move] nisso snapshot (sqlite):', e instanceof Error ? e.message : e)
        throw new LocalizedError('homebase.nissoSnapshot', { profile: profileOf(home) })
      }
    },
    async count(home) {
      try {
        const r = await run(['stats', '--home', home], '')
        const a = answer(r.stdout)
        if (a.ok !== true || typeof a.live !== 'number') throw new Error(`nisso stats failed: exit ${r.code}`)
        return a.live
      } catch (e) {
        if (!(e instanceof NissoCliMissing)) throw e
        return sqliteLiveCount(home)
      }
    }
  }
}

/**
 * The memory backend as prefs.json on disk says now (review minor): a move swaps the brain files, prefs.json
 * included, under a Prefs object that cached the old value at load. Falls back to `fallback()` when the file or its
 * `engine.memory` is missing or invalid.
 */
export function diskMemoryBackend(prefsFile: string, fallback: () => MemoryBackend): () => MemoryBackend {
  return () => {
    try {
      const m = (JSON.parse(fs.readFileSync(prefsFile, 'utf8')) as { engine?: { memory?: unknown } })?.engine?.memory
      if (m === 'nisso' || m === 'hindsight' || m === 'none') return m
    } catch {
      /* missing or unreadable: the loaded value */
    }
    return fallback()
  }
}
