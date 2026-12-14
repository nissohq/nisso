import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { LocalizedError } from '../../shared/i18n/errors'
import type { GuestMemory } from '../../shared/sharing-host'
import { nissoDbPath } from '../memory/nisso-view'
import type { RunCli } from '../memory/sink'

// What a guest taught the owner's bot: the rows in that bot's own memory whose author is the guest's share, whatever
// memory the share uses now. The database is only read here; what changes it is the memory plugin itself.

/** The bot that was lent. */
export interface MemoryOwner {
  home: string
  agentId: string
}

const authorOf = (share: string): string => `share-${share}`

function exists(file: string): boolean {
  try {
    fs.statSync(file)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new LocalizedError('sharing.memoryUnreadable')
  }
}

/** The bots in whose memory there is something from that share. One that cannot be read is an error. */
export function ownersOf(homes: string[], share: string): MemoryOwner[] {
  return homes.flatMap((home) => {
    const file = nissoDbPath(home)
    if (!exists(file)) return []
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(file, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 2000')
      const hasAuthor = (table: string): boolean => (db!.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).some((c) => c.name === 'author')
      if (!hasAuthor('memories') || !hasAuthor('daily_logs')) return []
      const rows = db.prepare('SELECT agent_id FROM memories WHERE author = ? UNION SELECT agent_id FROM daily_logs WHERE author = ?').all(authorOf(share), authorOf(share))
      return rows.map((r) => ({ home, agentId: String(r.agent_id) }))
    } catch (e) {
      console.error('[sharing] a memory cannot be read:', e instanceof Error ? e.message : e)
      throw new LocalizedError('sharing.memoryUnreadable')
    } finally {
      db?.close()
    }
  })
}

/** Newest first. No memory yet: none. One that cannot be read is an error. */
export function guestMemories(o: MemoryOwner, share: string): GuestMemory[] {
  const file = nissoDbPath(o.home)
  if (!exists(file)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    const columns = db.prepare("SELECT name FROM pragma_table_info('memories')").all() as { name: string }[]
    if (columns.length === 0) throw new Error('no memories')
    if (!columns.some((c) => c.name === 'author')) return [] // from before there were guests
    const memories = db.prepare(
      `SELECT id, content, date(created_at, 'unixepoch', 'localtime') AS day, created_at AS at FROM memories m
       WHERE author = ? AND agent_id = ? AND retracted_at IS NULL AND NOT EXISTS (SELECT 1 FROM daily_log_memory k WHERE k.memory_id = m.id)`
    ).all(authorOf(share), o.agentId)
    // One whose copy among the memories was taken back is hidden everywhere.
    const logs = db.prepare(
      `SELECT l.id, l.content, l.date AS day, l.created_at AS at FROM daily_logs l
       LEFT JOIN daily_log_memory k ON k.daily_log_id = l.id LEFT JOIN memories m ON m.id = k.memory_id
       WHERE l.author = ? AND l.agent_id = ? AND m.retracted_at IS NULL`
    ).all(authorOf(share), o.agentId)
    const rows = [...memories.map((r) => ({ ...r, kind: 'memory' as const })), ...logs.map((r) => ({ ...r, kind: 'log' as const }))]
    return rows
      .sort((a: Record<string, unknown>, b: Record<string, unknown>) => Number(b.at) - Number(a.at))
      .map((r: Record<string, unknown>) => ({
        id: `${r.kind === 'log' ? 'l' : 'm'}${String(r.id)}`, text: String(r.content), date: typeof r.day === 'string' ? r.day : null, kind: r.kind as GuestMemory['kind']
      }))
  } catch (e) {
    console.error('[sharing] a memory cannot be read:', e instanceof Error ? e.message : e)
    throw new LocalizedError('sharing.memoryUnreadable')
  } finally {
    db?.close()
  }
}

/** `id`: one of those `guestMemories` gave, or all, also what it did not give. */
export async function forgetMemories(cli: RunCli, o: MemoryOwner, share: string, id: string): Promise<void> {
  const one = /^([ml])(\d{1,15})$/.exec(id)
  if (!one && id !== 'all') throw new LocalizedError('sharing.forgetFailed')
  if (id === 'all' && !exists(nissoDbPath(o.home))) return
  const which = one ? [one[1] === 'l' ? '--log' : '--memory', one[2]] : ['--all']
  let ok = false
  try {
    const r = await cli(['forget', '--home', o.home, '--agent', o.agentId, '--author', authorOf(share), ...which], '')
    ok = r.code === 0 && JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '').ok === true
  } catch (e) {
    console.error('[sharing] a memory could not be forgotten:', e instanceof Error ? e.message : e)
  }
  if (!ok) throw new LocalizedError('sharing.forgetFailed')
}
