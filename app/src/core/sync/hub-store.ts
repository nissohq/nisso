import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { GatewayOwner } from '../../shared/sync'

/** `<data>/sync/` on either machine: the hub store lives here on the VPS, the client state on the Mac. */
export const SYNC_DIR = 'sync'
export const HUB_DB = 'hub.db'

/** The hub store's schema version (PRAGMA user_version). Phase 2 adds the document tables as version 2. */
const SCHEMA = 1

/**
 * The hub's store (spec 2026-12-12 §5.1), on the VPS only: `<data>/sync/hub.db` through node:sqlite. Phase 1 holds
 * the machines that talk to the hub and the gateway owner table (§8); every change of owner is one transaction.
 */
export interface HubStore {
  /** Records that a machine talked to the hub (its kind and when, hub time). */
  seen(machine: string, kind: 'mac' | 'vps', at: number): void
  /** When a machine last talked to the hub (hub time), or null. */
  lastSeen(machine: string): number | null
  owners(): GatewayOwner[]
  owner(profile: string, platform: string): GatewayOwner | null
  /** A first owner for a platform nobody owns yet; the existing row when there is one (never a change of owner). */
  claim(profile: string, platform: string, machine: string): GatewayOwner
  /** Step 1 of a handover: the pending target, if the caller's epoch is the current one. */
  askHandover(profile: string, platform: string, to: string, epoch: number): GatewayOwner | null
  /** Step 3: the new owner, epoch + 1, once the old owner let go (or a forced takeover). Null on a stale epoch. */
  commit(profile: string, platform: string, to: string, epoch: number): GatewayOwner | null
  /** Drops a pending handover (the old owner could not let go). */
  cancelHandover(profile: string, platform: string): void
  /** A bot that was deleted or renamed: its rows go (rename moves them). */
  renameProfile(from: string, to: string): void
  /**
   * The owner's selected machine (2026-12-12 owner decision): every messaging bot and scheduled job runs there. A
   * platform nobody owns yet is claimed for it, whoever asks first.
   */
  active(): { machine: string; epoch: number } | null
  /** Sets the selected machine; returns its new epoch. */
  setActive(machine: string): number
  close(): void
}

type Row = { profile: string; platform: string; owner: string; epoch: number; pending_to: string | null }
const toOwner = (r: Row): GatewayOwner => ({ profile: r.profile, platform: r.platform, owner: r.owner, epoch: Number(r.epoch), pendingTo: r.pending_to ?? null })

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
  const get = (profile: string, platform: string): GatewayOwner | null => {
    const r = db.prepare('SELECT profile, platform, owner, epoch, pending_to FROM gateway WHERE profile = ? AND platform = ?').get(profile, platform) as Row | undefined
    return r ? toOwner(r) : null
  }
  return {
    seen(machine, kind, at) {
      db.prepare('INSERT INTO machines (id, kind, last_seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, last_seen = excluded.last_seen').run(machine, kind, at)
    },
    lastSeen(machine) {
      const r = db.prepare('SELECT last_seen FROM machines WHERE id = ?').get(machine) as { last_seen: number } | undefined
      return r ? Number(r.last_seen) : null
    },
    owners: () => (db.prepare('SELECT profile, platform, owner, epoch, pending_to FROM gateway ORDER BY profile, platform').all() as Row[]).map(toOwner),
    owner: get,
    active: () => {
      const r = db.prepare('SELECT machine, epoch FROM active WHERE id = 1').get() as { machine: string; epoch: number } | undefined
      return r ? { machine: r.machine, epoch: Number(r.epoch) } : null
    },
    setActive: (machine) =>
      tx(() => {
        db.prepare('INSERT INTO active (id, machine, epoch) VALUES (1, ?, 1) ON CONFLICT(id) DO UPDATE SET machine = excluded.machine, epoch = active.epoch + 1').run(machine)
        return Number((db.prepare('SELECT epoch FROM active WHERE id = 1').get() as { epoch: number }).epoch)
      }),
    claim: (profile, platform, machine) =>
      tx(() => {
        const cur = get(profile, platform)
        if (cur) return cur
        const sel = db.prepare('SELECT machine FROM active WHERE id = 1').get() as { machine: string } | undefined
        db.prepare('INSERT INTO gateway (profile, platform, owner, epoch) VALUES (?, ?, ?, 1)').run(profile, platform, sel?.machine ?? machine)
        return get(profile, platform)!
      }),
    askHandover: (profile, platform, to, epoch) =>
      tx(() => {
        const cur = get(profile, platform)
        if (!cur || cur.epoch !== epoch) return null
        db.prepare('UPDATE gateway SET pending_to = ?, pending_at = ? WHERE profile = ? AND platform = ?').run(to, Date.now(), profile, platform)
        return get(profile, platform)
      }),
    commit: (profile, platform, to, epoch) =>
      tx(() => {
        const cur = get(profile, platform)
        if (!cur || cur.epoch !== epoch) return null
        db.prepare('UPDATE gateway SET owner = ?, epoch = epoch + 1, pending_to = NULL, pending_at = NULL WHERE profile = ? AND platform = ?').run(to, profile, platform)
        return get(profile, platform)
      }),
    cancelHandover(profile, platform) {
      db.prepare('UPDATE gateway SET pending_to = NULL, pending_at = NULL WHERE profile = ? AND platform = ?').run(profile, platform)
    },
    renameProfile(from, to) {
      tx(() => {
        db.prepare('DELETE FROM gateway WHERE profile = ?').run(to)
        db.prepare('UPDATE gateway SET profile = ? WHERE profile = ?').run(to, from)
      })
    },
    close: () => db.close()
  }
}
