import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseDocument } from 'yaml'
import { NISSO_AUX_TASKS } from '../../main/engine/builtin-config'
import { ENV_DOC, mergeEnvDoc, sha256 as sha256Hex, type EnvDoc } from './docs'
import { HUB_DB, SYNC_DIR } from './hub-store'

/**
 * The hub's documents (spec 2026-12-12 §5.1), in the same hub.db as the machines and the selection:
 *
 * - `docs`: the current revision of every logical path (content as bytes; the env doc is a JSON map of sealed values);
 * - `log`: one global, increasing `seq` of every change; clients pull "everything after my seq";
 * - `history`: older and losing versions (the last 20 per path, or 30 days, whichever keeps more);
 * - `conflicts`: one row per push that lost or won against another machine's save (§5.6);
 * - `mcp_place`: where an MCP server of a bot runs (§9).
 *
 * Bot lifecycle (§5.4) travels as log rows of kind `rename` (arg: the new name) and `delbot`.
 */

export interface PushFile {
  path: string
  /** The revision this machine last saw (0: none). */
  baseRev: number
  sha256: string
  /** base64 bytes; null deletes the doc. For the env doc: the JSON of the changed entries only. */
  content: string | null
}

export interface PushOp {
  kind: 'rename' | 'delbot'
  profile: string
  to?: string
}

export interface PushResult {
  revs: Record<string, number>
  /** Paths (or env keys as `path#KEY`) where another machine's save was kept or replaced. */
  conflicts: ConflictRow[]
  seq: number
}

export interface ConflictRow {
  id: number
  profile: string
  path: string
  /** The machine whose save was kept. */
  kept: string
  /** The machine whose save went to history. */
  lost: string
  /** The rev of the losing version in history (restorable). */
  lostRev: number
  at: number
}

/** The content bytes of one changes answer (base64 on the wire adds a third). */
const MAX_CHANGES_BYTES = 24 * 1024 * 1024

export interface Change {
  seq: number
  path: string
  rev: number
  kind: 'put' | 'del' | 'rename' | 'delbot' | 'conflict' | 'mcp'
  arg: string | null
  sha256: string | null
  content: string | null
  editedBy: string | null
  editedAt: number | null
}

/** A document as it goes over the wire (`content`: base64). */
export interface WireDoc {
  rev: number
  sha256: string
  content: string
}

export interface HistoryRow {
  path: string
  rev: number
  editedBy: string
  editedAt: number
  sha256: string
}

export const HISTORY_KEEP = 20
export const HISTORY_DAYS = 30

export interface DocStore {
  push(machine: string, at: number, files: PushFile[], ops?: PushOp[]): PushResult
  changes(since: number, limit?: number): { changes: Change[]; seq: number }
  head(): number
  doc(path: string): { rev: number; sha256: string; content: Buffer; editedBy: string; editedAt: number } | null
  history(path: string): HistoryRow[]
  /** Restores a history version as a new save by `machine` (§5.6 "Restore"). */
  restore(path: string, rev: number, machine: string, at: number): number | null
  conflictsSince(since: number): ConflictRow[]
  mcpPlaces(): { profile: string; server: string; place: string }[]
  setMcpPlace(profile: string, server: string, place: string | null): number
  close(): void
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, rev INTEGER NOT NULL, sha256 TEXT NOT NULL, content BLOB NOT NULL,
    edited_by TEXT NOT NULL, edited_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, rev INTEGER NOT NULL, kind TEXT NOT NULL, arg TEXT);
  CREATE TABLE IF NOT EXISTS history (path TEXT NOT NULL, rev INTEGER NOT NULL, sha256 TEXT NOT NULL, content BLOB NOT NULL,
    edited_by TEXT NOT NULL, edited_at INTEGER NOT NULL, PRIMARY KEY (path, rev));
  CREATE TABLE IF NOT EXISTS conflicts (id INTEGER PRIMARY KEY AUTOINCREMENT, seq INTEGER NOT NULL, profile TEXT NOT NULL, path TEXT NOT NULL,
    kept TEXT NOT NULL, lost TEXT NOT NULL, lost_rev INTEGER NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS mcp_place (profile TEXT NOT NULL, server TEXT NOT NULL, place TEXT NOT NULL, PRIMARY KEY (profile, server));
`

interface DocRow {
  path: string
  rev: number
  sha256: string
  content: Uint8Array
  edited_by: string
  edited_at: number
  deleted: number
}

const profileOf = (path: string): string => path.split('/')[1] ?? ''

/** Keys the engine keeps in config.yaml for itself (its schema version), not the owner's settings. */
const ENGINE_CONFIG_KEYS = new Set(['_config_version'])

/** What the app itself writes into a config, on each machine as that one needs it and when it gets to it. */
const APP_CONFIG: readonly (readonly [string, string])[] = [...NISSO_AUX_TASKS.map((t) => ['auxiliary', t] as const), ['auth', 'adopt_external_logins']]

/** Of these, one that only one of the two saves has is not the owner's change. Two different values are. */
function dropOneSided(a: unknown, b: unknown): void {
  const mapOf = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
  const both = [mapOf(a), mapOf(b)]
  for (const [section, key] of APP_CONFIG) {
    const parts = both.map((v) => mapOf(v?.[section]))
    if (parts.every((p) => p && key in p)) continue
    parts.forEach((p, i) => {
      if (!p || !(key in p)) return
      delete p[key]
      // Nothing else in it: as if it were not there.
      if (!Object.keys(p).length) delete both[i]![section]
    })
  }
}

/** Maps with their keys in order, so that the order a machine wrote them in does not count. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
  return v
}

/**
 * B4: two saves of a bot's config.yaml that hold the same settings: the same YAML 1.1 (as the engine reads it), whatever the key order and the
 * engine's schema version. Both machines' one-time channels cleanup (and an engine update) save it while the sync is
 * paused; that is not a conflict the owner has to look at. Anything that cannot be read as YAML compares by bytes.
 */
export function sameConfig(a: Buffer, b: Buffer): boolean {
  const read = (x: Buffer): Record<string, unknown> | null => {
    try {
      // Review M7: as the engine reads it (PyYAML, YAML 1.1: `on`/`yes` are booleans, `0755` is octal).
      const doc = parseDocument(x.toString('utf8'), { version: '1.1' })
      if (doc.errors.length) return null
      const v = doc.toJS({ maxAliasCount: 100 }) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const k of ENGINE_CONFIG_KEYS) delete (v as Record<string, unknown>)[k]
      return { v }
    } catch {
      return null
    }
  }
  const x = read(a)
  const y = read(b)
  if (!x || !y) return false
  dropOneSided(x.v, y.v)
  return JSON.stringify(canonical(x.v)) === JSON.stringify(canonical(y.v))
}
const CRON_JOB_DOC = /^bot\/[^/]+\/cron\/[A-Za-z0-9_-]{1,64}\.json$/

/**
 * B6: two saves of a job's doc that differ only in its home, at the same home epoch: both machines gave the job a home
 * at once (the first pass after an update, or two moves at once). Not the owner's conflict: the machines' own tie-break
 * decides (`'mac' < 'vps'`, cron-sync). Returns which save wins, or null when the saves differ otherwise.
 */
export function homeRace(cur: Buffer, incoming: Buffer): 'cur' | 'incoming' | null {
  const read = (b: Buffer): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(b.toString('utf8')) as unknown
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  const a = read(cur)
  const b = read(incoming)
  if (!a || !b || typeof a.home !== 'string' || typeof b.home !== 'string' || a.homeEpoch !== b.homeEpoch) return null
  const rest = (d: Record<string, unknown>) => JSON.stringify(canonical({ ...d, home: undefined, homeEpoch: undefined }))
  if (rest(a) !== rest(b)) return null
  return b.home < a.home ? 'incoming' : 'cur'
}

/**
 * A last-runs doc (`{ by, runs: { <uid>: ms } }`) that is newer than the one here: no run older than here, and one run
 * newer or new. Run times only grow, so the writer's latest copy is the newest; an unreadable one is not newer.
 */
function newerRuns(cur: Buffer, incoming: Buffer): boolean {
  const runs = (b: Buffer): Record<string, unknown> | null => {
    try {
      const r = (JSON.parse(b.toString('utf8')) as { runs?: unknown }).runs
      return r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  const a = runs(cur)
  const b = runs(incoming)
  if (!a || !b) return false
  let newer = false
  for (const [uid, t] of Object.entries(b)) {
    if (typeof t !== 'number') return false
    const was = a[uid]
    if (typeof was === 'number' && was > t) return false
    if (typeof was !== 'number' || t > was) newer = true
  }
  return newer
}

/** Docs only one machine writes (`cronlast-<machine>.json`, its last runs); the other only sends them on as they came. */
const SINGLE_WRITER = /^bot\/[^/]+\/cronlast-(mac|vps)\.json$/
const isConfig = (path: string): boolean => path.endsWith('/config.yaml') && path.split('/').length === 3
const isEnv = (path: string): boolean => path.endsWith(`/${ENV_DOC}`) && path.split('/').length === 3

export function openDocStore(dataDir: string, now: () => number = Date.now): DocStore {
  const dir = join(dataDir, SYNC_DIR)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, HUB_DB))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA_SQL)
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
  const getDoc = (path: string): DocRow | null => (db.prepare('SELECT * FROM docs WHERE path = ?').get(path) as DocRow | undefined) ?? null
  const log = (path: string, rev: number, kind: Change['kind'], arg: string | null = null): number =>
    Number(db.prepare('INSERT INTO log (path, rev, kind, arg) VALUES (?, ?, ?, ?)').run(path, rev, kind, arg).lastInsertRowid)
  const keepHistory = (r: { path: string; rev: number; sha256: string; content: Uint8Array; by: string; at: number }): void => {
    // A deleted doc's empty content, as it was read, would be written as NULL: a copy is not.
    db.prepare('INSERT OR REPLACE INTO history (path, rev, sha256, content, edited_by, edited_at) VALUES (?, ?, ?, ?, ?, ?)').run(r.path, r.rev, r.sha256, Buffer.from(r.content), r.by, r.at)
    // The last HISTORY_KEEP versions, or every one from the last HISTORY_DAYS days, whichever keeps more.
    const cutoff = now() - HISTORY_DAYS * 86_400_000
    db.prepare(
      `DELETE FROM history WHERE path = ? AND edited_at < ? AND rev NOT IN (SELECT rev FROM history WHERE path = ? ORDER BY rev DESC LIMIT ${HISTORY_KEEP})`
    ).run(r.path, cutoff, r.path)
  }
  const conflict = (path: string, kept: string, lost: string, lostRev: number, at: number, by: string): ConflictRow => {
    const seq = log(path, lostRev, 'conflict', JSON.stringify({ kept, lost, by }))
    // The screens list a week of conflicts; a month is kept, then they go.
    db.prepare('DELETE FROM conflicts WHERE at < ?').run(at - 30 * 86_400_000)
    const id = Number(db.prepare('INSERT INTO conflicts (seq, profile, path, kept, lost, lost_rev, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(seq, profileOf(path), path, kept, lost, lostRev, at).lastInsertRowid)
    return { id, profile: profileOf(path), path, kept, lost, lostRev, at }
  }
  const write = (path: string, rev: number, sha: string, content: Buffer, by: string, at: number, deleted: boolean): number => {
    db.prepare(
      'INSERT INTO docs (path, rev, sha256, content, edited_by, edited_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(path) DO UPDATE SET rev = excluded.rev, sha256 = excluded.sha256, content = excluded.content, edited_by = excluded.edited_by, edited_at = excluded.edited_at, deleted = excluded.deleted'
    ).run(path, rev, sha, content, by, at, deleted ? 1 : 0)
    return log(path, rev, deleted ? 'del' : 'put')
  }

  function pushFile(machine: string, at: number, f: PushFile, out: PushResult): void {
    // A file whose bytes do not match its hash (cut in transit, or a bug) is not stored; the sender pushes it again.
    if (f.content !== null && !isEnv(f.path) && sha256Hex(Buffer.from(f.content, 'base64')) !== f.sha256) return
    const cur = getDoc(f.path)
    const curRev = cur?.rev ?? 0
    if (isEnv(f.path)) {
      // §6.1: merged per key; a key changed on both machines keeps the later save, the other goes to history.
      const curDoc: EnvDoc = cur && !cur.deleted ? (JSON.parse(Buffer.from(cur.content).toString('utf8')) as EnvDoc) : {}
      const incoming = JSON.parse(Buffer.from(f.content ?? 'e30=', 'base64').toString('utf8')) as EnvDoc
      const stale = f.baseRev !== curRev
      const { doc, lost, won } = mergeEnvDoc(curDoc, incoming, f.baseRev, curRev + 1)
      const body = Buffer.from(JSON.stringify(doc))
      const sha = sha256Hex(body)
      if (cur && cur.sha256 === sha) {
        out.revs[f.path] = curRev
        return
      }
      if (cur && stale && (lost.length || won.length)) {
        keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        for (const k of lost) out.conflicts.push(conflict(`${f.path}#${k}`, curDoc[k].by, machine, curRev, at, machine))
        for (const k of won) out.conflicts.push(conflict(`${f.path}#${k}`, machine, curDoc[k].by, curRev, at, machine))
      }
      out.seq = write(f.path, curRev + 1, sha, body, machine, at, false)
      out.revs[f.path] = curRev + 1
      return
    }
    const deleted = f.content === null
    if (cur && (deleted ? cur.deleted === 1 : !cur.deleted && cur.sha256 === f.sha256)) {
      // The same content already (e.g. both machines made the same file): no conflict, just this rev.
      out.revs[f.path] = curRev
      return
    }
    if (!cur && deleted) {
      out.revs[f.path] = 0
      return
    }
    const content = deleted ? Buffer.alloc(0) : Buffer.from(f.content as string, 'base64')
    if (cur && f.baseRev !== curRev) {
      // §5.6: another machine saved this file since this one last saw it. The later save (hub clock) wins.
      const same = !deleted && !cur.deleted && isConfig(f.path) && sameConfig(Buffer.from(cur.content), content)
      // B8: this machine saved it last itself (its outbox drains a chain of its own saves): its newer save, no conflict.
      if (cur.edited_by === machine) {
        keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        out.seq = write(f.path, curRev + 1, deleted ? '' : f.sha256, content, machine, at, deleted)
        out.revs[f.path] = curRev + 1
        return
      }
      // B8: a single-writer doc (a machine's own last runs) never conflicts. A copy that is not newer than the one here
      // (sent on late by the other machine) leaves it; a newer one (the writer's own, over a copy the other machine sent
      // on, M-B8a) is written.
      if (SINGLE_WRITER.test(f.path)) {
        if (deleted || cur.deleted || !newerRuns(Buffer.from(cur.content), content)) {
          out.revs[f.path] = curRev
          return
        }
        keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        out.seq = write(f.path, curRev + 1, f.sha256, content, machine, at, false)
        out.revs[f.path] = curRev + 1
        return
      }
      const race = !deleted && !cur.deleted && CRON_JOB_DOC.test(f.path) ? homeRace(Buffer.from(cur.content), content) : null
      if (race === 'cur') {
        out.revs[f.path] = curRev
        return
      }
      if (race === 'incoming') {
        keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        out.seq = write(f.path, curRev + 1, f.sha256, content, machine, at, false)
        out.revs[f.path] = curRev + 1
        return
      }
      if (at >= cur.edited_at) {
        keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        out.seq = write(f.path, curRev + 1, deleted ? '' : f.sha256, content, machine, at, deleted)
        out.revs[f.path] = curRev + 1
        if (!same) out.conflicts.push(conflict(f.path, machine, cur.edited_by, curRev, at, machine))
      } else {
        // The incoming save is older: kept in history under a rev of its own, the current one stays.
        const lostRev = -(Number((db.prepare('SELECT count(*) AS n FROM history WHERE path = ? AND rev < 0').get(f.path) as { n: number }).n) + 1)
        keepHistory({ path: f.path, rev: lostRev, sha256: deleted ? '' : f.sha256, content, by: machine, at })
        out.revs[f.path] = curRev
        if (!same) out.conflicts.push(conflict(f.path, cur.edited_by, machine, lostRev, at, machine))
      }
      return
    }
    if (cur && !cur.deleted) keepHistory({ path: f.path, rev: curRev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
    out.seq = write(f.path, curRev + 1, deleted ? '' : f.sha256, content, machine, at, deleted)
    out.revs[f.path] = curRev + 1
  }

  function applyOp(machine: string, at: number, op: PushOp, out: PushResult): void {
    const prefix = `bot/${op.profile}/`
    const rows = db.prepare("SELECT * FROM docs WHERE path LIKE ? ESCAPE '\\' AND deleted = 0").all(`${prefix.replace(/[%_\\]/g, '\\$&')}%`) as unknown as DocRow[]
    if (op.kind === 'rename' && op.to) {
      // The rename row comes first: a client renames the bot before it sees its files under the new name.
      out.seq = log(`bot/${op.profile}`, 0, 'rename', op.to)
      const to = `bot/${op.to}/`
      for (const r of rows) {
        const np = to + r.path.slice(prefix.length)
        const cur = getDoc(np)
        write(np, (cur?.rev ?? 0) + 1, r.sha256, Buffer.from(r.content), machine, at, false)
        write(r.path, r.rev + 1, '', Buffer.alloc(0), machine, at, true)
      }
      db.prepare('UPDATE mcp_place SET profile = ? WHERE profile = ?').run(op.to, op.profile)
    } else if (op.kind === 'delbot') {
      for (const r of rows) {
        keepHistory({ path: r.path, rev: r.rev, sha256: r.sha256, content: r.content, by: r.edited_by, at: r.edited_at })
        write(r.path, r.rev + 1, '', Buffer.alloc(0), machine, at, true)
      }
      out.seq = log(`bot/${op.profile}`, 0, 'delbot', machine)
    }
  }

  return {
    push(machine, at, files, ops = []) {
      return tx(() => {
        const out: PushResult = { revs: {}, conflicts: [], seq: 0 }
        for (const op of ops) applyOp(machine, at, op, out)
        for (const f of files) pushFile(machine, at, f, out)
        out.seq = Math.max(out.seq, Number((db.prepare('SELECT coalesce(max(seq), 0) AS s FROM log').get() as { s: number }).s))
        return out
      })
    },
    changes(since, limit = 500) {
      const rows = db
        .prepare(
          'SELECT l.seq, l.path, l.rev, l.kind, l.arg, d.sha256, d.content, d.edited_by, d.edited_at, d.rev AS cur_rev, d.deleted FROM log l ' +
            'LEFT JOIN docs d ON d.path = l.path WHERE l.seq > ? ORDER BY l.seq LIMIT ?'
        )
        .all(since, limit) as unknown as (DocRow & { seq: number; kind: Change['kind']; arg: string | null; cur_rev: number })[]
      const changes: Change[] = []
      let bytes = 0
      let last = since
      for (const r of rows) {
        // An older put of a path that changed again later is skipped: the newest row carries the content.
        if ((r.kind === 'put' || r.kind === 'del') && r.cur_rev !== r.rev) {
          last = r.seq
          continue
        }
        const withContent = r.kind === 'put' && !r.deleted
        // One answer stays well under the body limits: the rest comes with the next pull.
        if (withContent && changes.length && bytes + r.content.byteLength > MAX_CHANGES_BYTES) break
        if (withContent) bytes += r.content.byteLength
        last = r.seq
        changes.push({
          seq: r.seq,
          path: r.path,
          rev: r.rev,
          kind: r.kind,
          arg: r.arg,
          sha256: withContent ? r.sha256 : null,
          content: withContent ? Buffer.from(r.content).toString('base64') : null,
          editedBy: r.edited_by ?? null,
          editedAt: r.edited_at ?? null
        })
      }
      return { changes, seq: last }
    },
    head: () => Number((db.prepare('SELECT coalesce(max(seq), 0) AS s FROM log').get() as { s: number }).s),
    doc(path) {
      const r = getDoc(path)
      return r && !r.deleted ? { rev: r.rev, sha256: r.sha256, content: Buffer.from(r.content), editedBy: r.edited_by, editedAt: r.edited_at } : null
    },
    history(path) {
      return (db.prepare('SELECT path, rev, sha256, edited_by, edited_at FROM history WHERE path = ? ORDER BY edited_at DESC').all(path) as unknown as {
        path: string
        rev: number
        sha256: string
        edited_by: string
        edited_at: number
      }[]).map((r) => ({ path: r.path, rev: r.rev, sha256: r.sha256, editedBy: r.edited_by, editedAt: r.edited_at }))
    },
    restore(path, rev, machine, at) {
      return tx(() => {
        const h = db.prepare('SELECT * FROM history WHERE path = ? AND rev = ?').get(path, rev) as { sha256: string; content: Uint8Array } | undefined
        const cur = getDoc(path)
        if (!h) return null
        if (cur) keepHistory({ path, rev: cur.rev, sha256: cur.sha256, content: cur.content, by: cur.edited_by, at: cur.edited_at })
        const next = (cur?.rev ?? 0) + 1
        write(path, next, h.sha256, Buffer.from(h.content), machine, at, h.sha256 === '')
        return next
      })
    },
    conflictsSince(since) {
      return (db.prepare('SELECT id, profile, path, kept, lost, lost_rev, at FROM conflicts WHERE seq > ? ORDER BY id').all(since) as unknown as {
        id: number
        profile: string
        path: string
        kept: string
        lost: string
        lost_rev: number
        at: number
      }[]).map((r) => ({ id: r.id, profile: r.profile, path: r.path, kept: r.kept, lost: r.lost, lostRev: r.lost_rev, at: r.at }))
    },
    mcpPlaces: () => db.prepare('SELECT profile, server, place FROM mcp_place ORDER BY profile, server').all() as unknown as { profile: string; server: string; place: string }[],
    setMcpPlace(profile, server, place) {
      return tx(() => {
        if (place) db.prepare('INSERT INTO mcp_place (profile, server, place) VALUES (?, ?, ?) ON CONFLICT(profile, server) DO UPDATE SET place = excluded.place').run(profile, server, place)
        else db.prepare('DELETE FROM mcp_place WHERE profile = ? AND server = ?').run(profile, server)
        // Each machine re-writes that bot's config overlay when it sees this row.
        return log(`bot/${profile}/config.yaml`, 0, 'mcp', server)
      })
    },
    close: () => db.close()
  }
}

export const wireDoc = (d: ReturnType<DocStore['doc']>): WireDoc | null => d && { rev: d.rev, sha256: d.sha256, content: d.content.toString('base64') }
