import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryBackend } from '../../shared/engine'
import { HUB_DB, SYNC_DIR } from './hub-store'
import { isMemItem, MEM_FILES, mergeMemory, type MemItem, type MemoryRow } from './memory-items'

/**
 * The hub's shared memory (spec 2026-12-12 §7), in the same hub.db: the reference copy every machine replicates.
 *
 * - `mem_items`: one row per bot and uid (memory rows and daily-log rows), merged by the §7.2 rules; `seq` is the
 *   change that last moved it, `by` the machine whose push did. A machine pulls "everything after my seq" and skips
 *   what it sent itself.
 * - `mem_files`: the engine's MEMORY.md / USER.md per bot, compare-and-set by `rev` (the client merges, §7.3).
 * - `mem_meta`: the change counter, this hub's instance id (a rebuilt hub has another: clients start over) and each
 *   machine's memory backend (§7.5).
 */

export interface MemEntry {
  seq: number
  bot: string
  by: string
  item?: MemItem
  file?: { name: string; rev: number; text: string }
}

export interface MemChanges {
  entries: MemEntry[]
  seq: number
  more: boolean
  instance: string
  backends: Record<string, MemoryBackend>
}

export type FilePush = { ok: true; rev: number } | { ok: false; rev: number; text: string }

export interface MemStore {
  instance(): string
  push(machine: string, bot: string, items: MemItem[]): { seq: number; stored: number }
  pushFile(machine: string, bot: string, name: string, text: string, baseRev: number): FilePush
  changes(since: number, limit?: number): MemChanges
  setBackend(machine: string, backend: MemoryBackend): void
  backends(): Record<string, MemoryBackend>
  close(): void
}

/** One answer stays well under the body limits; the rest comes with the next pull. */
const MAX_CHANGES_BYTES = 16 * 1024 * 1024
export const MAX_MEM_FILE = 256 * 1024
const BOT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const BACKENDS: readonly MemoryBackend[] = ['nisso', 'hindsight', 'none']

export function openMemStore(dataDir: string): MemStore {
  const dir = join(dataDir, SYNC_DIR)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, HUB_DB))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS mem_items (bot TEXT NOT NULL, uid TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
      seq INTEGER NOT NULL, by TEXT NOT NULL, PRIMARY KEY (bot, uid));
    CREATE INDEX IF NOT EXISTS idx_mem_items_seq ON mem_items(seq);
    CREATE TABLE IF NOT EXISTS mem_files (bot TEXT NOT NULL, name TEXT NOT NULL, rev INTEGER NOT NULL, text TEXT NOT NULL,
      seq INTEGER NOT NULL, by TEXT NOT NULL, PRIMARY KEY (bot, name));
    CREATE INDEX IF NOT EXISTS idx_mem_files_seq ON mem_files(seq);
    CREATE TABLE IF NOT EXISTS mem_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  db.prepare('INSERT OR IGNORE INTO mem_meta (key, value) VALUES (?, ?)').run('instance', randomBytes(12).toString('hex'))
  db.prepare("INSERT OR IGNORE INTO mem_meta (key, value) VALUES ('seq', '0')").run()
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const r = fn()
      db.exec('COMMIT')
      return r
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const meta = (key: string): string | null => (db.prepare('SELECT value FROM mem_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
  const nextSeq = (): number => {
    const n = Number(meta('seq') ?? 0) + 1
    db.prepare("UPDATE mem_meta SET value = ? WHERE key = 'seq'").run(String(n))
    return n
  }
  const head = (): number => Number(meta('seq') ?? 0)
  const backends = (): Record<string, MemoryBackend> => {
    const rows = db.prepare("SELECT key, value FROM mem_meta WHERE key LIKE 'backend:%'").all() as unknown as { key: string; value: string }[]
    return Object.fromEntries(rows.map((r) => [r.key.slice('backend:'.length), r.value as MemoryBackend]))
  }

  return {
    instance: () => meta('instance') as string,
    push(machine, bot, items) {
      if (!BOT.test(bot)) throw new Error('bad bot')
      return tx(() => {
        let stored = 0
        for (const it of items) {
          if (!isMemItem(it)) continue
          const row = db.prepare('SELECT body FROM mem_items WHERE bot = ? AND uid = ?').get(bot, it.uid) as { body: string } | undefined
          let next: MemItem | null = { ...it, seq: null }
          if (row) {
            const cur = JSON.parse(row.body) as MemItem
            // A daily-log row never changes; a memory row merges.
            next = cur.t === 'memory' && it.t === 'memory' ? mergeMemory(cur, it as MemoryRow) : null
          }
          if (!next) continue
          db.prepare('INSERT INTO mem_items (bot, uid, kind, body, seq, by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bot, uid) DO UPDATE SET body = excluded.body, seq = excluded.seq, by = excluded.by').run(
            bot,
            it.uid,
            it.t,
            JSON.stringify(next),
            nextSeq(),
            machine
          )
          stored += 1
        }
        return { seq: head(), stored }
      })
    },
    pushFile(machine, bot, name, text, baseRev) {
      if (!BOT.test(bot) || !(MEM_FILES as readonly string[]).includes(name) || text.length > MAX_MEM_FILE) throw new Error('bad memory file')
      return tx(() => {
        const cur = db.prepare('SELECT rev, text FROM mem_files WHERE bot = ? AND name = ?').get(bot, name) as { rev: number; text: string } | undefined
        const rev = Number(cur?.rev ?? 0)
        if (cur && cur.text === text) return { ok: true as const, rev }
        if (rev !== baseRev) return { ok: false as const, rev, text: cur?.text ?? '' }
        db.prepare('INSERT INTO mem_files (bot, name, rev, text, seq, by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bot, name) DO UPDATE SET rev = excluded.rev, text = excluded.text, seq = excluded.seq, by = excluded.by').run(
          bot,
          name,
          rev + 1,
          text,
          nextSeq(),
          machine
        )
        return { ok: true as const, rev: rev + 1 }
      })
    },
    changes(since, limit = 500) {
      const rows = db
        .prepare(
          "SELECT seq, bot, by, body, NULL AS name, NULL AS rev, NULL AS text FROM mem_items WHERE seq > ? UNION ALL SELECT seq, bot, by, NULL AS body, name, rev, text FROM mem_files WHERE seq > ? ORDER BY seq LIMIT ?"
        )
        .all(since, since, limit + 1) as unknown as { seq: number; bot: string; by: string; body: string | null; name: string | null; rev: number | null; text: string | null }[]
      const entries: MemEntry[] = []
      let bytes = 0
      let more = rows.length > limit
      let last = since
      for (const r of rows.slice(0, limit)) {
        const size = (r.body ?? r.text ?? '').length
        if (entries.length && bytes + size > MAX_CHANGES_BYTES) {
          more = true
          break
        }
        bytes += size
        last = Number(r.seq)
        entries.push(
          r.body !== null
            ? { seq: last, bot: r.bot, by: r.by, item: JSON.parse(r.body) as MemItem }
            : { seq: last, bot: r.bot, by: r.by, file: { name: r.name as string, rev: Number(r.rev), text: r.text as string } }
        )
      }
      return { entries, seq: last, more, instance: meta('instance') as string, backends: backends() }
    },
    setBackend(machine, backend) {
      if (!BACKENDS.includes(backend)) return
      db.prepare('INSERT INTO mem_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`backend:${machine}`, backend)
    },
    backends,
    close: () => db.close()
  }
}
