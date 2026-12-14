// @vitest-environment node
// Spec R5 / Task 27: the app's Node reads nisso_memory's WAL + FTS5 database read-only through node:sqlite.
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { pythonMemoryHome } from './fixtures'

describe('node:sqlite reads the Python store (R5)', () => {
  const home = pythonMemoryHome([{ content: 'Yesterday we settled the invoices with the accountant', keywords: 'accountant, invoice' }])
  it.skipIf(!home)('opens the WAL DB read-only and runs memories_fts MATCH', () => {
    const file = join(home as string, 'nisso_memory', 'memory.db')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal')
      const rows = db.prepare("SELECT rowid AS id, content FROM memories_fts WHERE memories_fts MATCH 'accountant*'").all() as { id: number; content: string }[]
      expect(rows.map((r) => r.id)).toEqual([1])
      expect(() => db.exec('DELETE FROM memories')).toThrow(/readonly/)
    } finally {
      db.close()
    }
  })
})
