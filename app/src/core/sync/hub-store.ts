import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SkewReason } from '../../shared/sync'

/** `<data>/sync/` on either machine: the hub store lives here on the VPS, the client state on the Mac. */
export const SYNC_DIR = 'sync'
export const HUB_DB = 'hub.db'

/** The hub store's schema version (PRAGMA user_version). Phase 2 adds the document tables as version 2. */
const SCHEMA = 1

/**
 * The hub's store (spec 2026-12-12 §5.1), on the VPS only: `<data>/sync/hub.db` through node:sqlite. It holds the
 * machines that talk to the hub (when each was last seen) and the owner's selected machine. The `gateway` table of an
 * older Nisso (the messaging platforms' owners, removed 2026-12-18) stays in the file for a downgrade; nothing reads it.
 */
export interface HubStore {
  /** Records that a machine talked to the hub (its kind and when, hub time). */
  seen(machine: string, kind: 'mac' | 'vps', at: number): void
  /** When a machine last talked to the hub (hub time), or null. */
  lastSeen(machine: string): number | null
  /** Records the version skew of a machine's request (null: the versions match). */
  noteSkew(machine: string, skew: SkewReason, at: number): void
  /** The version skew of the machine's last request; undefined: it has not talked to this hub since it was updated. */
  lastSkew(machine: string): SkewReason | undefined
  /** The owner's selected machine: the one the switcher shows. */
  active(): { machine: string; epoch: number } | null
  /** Sets the selected machine; returns its new epoch. */
  setActive(machine: string): number
  close(): void
}

export function openHubStore(dataDir: string): HubStore {
  const dir = join(dataDir, SYNC_DIR)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, HUB_DB))
  db.exec('PRAGMA journal_mode = WAL')
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  if (version < SCHEMA) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, kind TEXT NOT NULL, last_seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gateway (
        profile TEXT NOT NULL, platform TEXT NOT NULL, owner TEXT NOT NULL, epoch INTEGER NOT NULL,
        pending_to TEXT, pending_at INTEGER, PRIMARY KEY (profile, platform)
      );
      PRAGMA user_version = ${SCHEMA};
    `)
  }
  db.exec('CREATE TABLE IF NOT EXISTS active (id INTEGER PRIMARY KEY CHECK (id = 1), machine TEXT NOT NULL, epoch INTEGER NOT NULL)')
  db.exec('CREATE TABLE IF NOT EXISTS skews (id TEXT PRIMARY KEY, skew TEXT, at INTEGER NOT NULL)')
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
  return {
    seen(machine, kind, at) {
      db.prepare('INSERT INTO machines (id, kind, last_seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, last_seen = excluded.last_seen').run(machine, kind, at)
    },
    lastSeen(machine) {
      const r = db.prepare('SELECT last_seen FROM machines WHERE id = ?').get(machine) as { last_seen: number } | undefined
      return r ? Number(r.last_seen) : null
    },
    noteSkew(machine, skew, at) {
      db.prepare('INSERT INTO skews (id, skew, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET skew = excluded.skew, at = excluded.at').run(machine, skew, at)
    },
    lastSkew(machine) {
      const r = db.prepare('SELECT skew FROM skews WHERE id = ?').get(machine) as { skew: string | null } | undefined
      if (!r) return undefined
      return r.skew === 'protocol' || r.skew === 'core' ? r.skew : null
    },
    active: () => {
      const r = db.prepare('SELECT machine, epoch FROM active WHERE id = 1').get() as { machine: string; epoch: number } | undefined
      return r ? { machine: r.machine, epoch: Number(r.epoch) } : null
    },
    setActive: (machine) =>
      tx(() => {
        db.prepare('INSERT INTO active (id, machine, epoch) VALUES (1, ?, 1) ON CONFLICT(id) DO UPDATE SET machine = excluded.machine, epoch = active.epoch + 1').run(machine)
        return Number((db.prepare('SELECT epoch FROM active WHERE id = 1').get() as { epoch: number }).epoch)
      }),
    close: () => db.close()
  }
}
