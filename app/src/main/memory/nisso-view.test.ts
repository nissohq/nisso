// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { fts5Python, pythonStoreHome } from './fixtures'
import { ftsTokens, nissoDbId, nissoDbPath, nissoEmbedderStatus, nissoViewSource } from './nisso-view'

const today = (() => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
})()

const home = pythonStoreHome({
  identity: 'local:multilingual-e5-small-int8@384',
  memories: [
    { content: 'Anna is the accountant, she sends the tax return on the 5th of every month', tier: 'warm', keywords: 'anna, accountant', embedded: true },
    { content: 'The accountant costs 40 thousand dollars a month', tier: 'warm', keywords: 'accountant, fee', daysAgo: 2 },
    { content: 'Oven service tomorrow at 9', tier: 'hot', keywords: 'oven, service', embedded: true },
    { content: 'Old flour supplier: Mill Ltd.', tier: 'cold', keywords: 'flour, supplier', daysAgo: 40 },
    { content: 'A mistake, taken back', tier: 'warm', keywords: 'anna', retracted: true }
  ],
  logs: [
    { content: 'We talked over the Christmas order', date: today },
    { content: 'Summary of the day: Christmas order, oven service', date: today, kind: 'digest' },
    { content: 'Stocktaking', date: '2026-01-02' }
  ]
})

describe.skipIf(!home)('nissoViewSource (read-only node:sqlite)', () => {
  const src = nissoViewSource({ profileDir: (p) => (p === 'default' ? (home as string) : join(home as string, 'profiles', p)) })

  it('stats by tier and pending', async () => {
    const s = await src.stats('default')
    // The daily-log entries are mirrored as cold rows by the store (2 entries; the digest is not mirrored).
    expect(s.byType).toEqual({ hot: 1, warm: 2, cold: 3, shared: 0 })
    expect(s.memories).toBe(6)
    expect(s.documents).toBe(3)
    expect(s.pending).toBe(4)
    expect(nissoEmbedderStatus(home as string)).toEqual({ identity: 'local:multilingual-e5-small-int8@384', pending: 4 })
    expect((await src.banks('default')).banks[0]).toMatchObject({ id: 'default', factCount: 6 })
  })

  it('graph from keyword co-occurrence (system keywords left out)', async () => {
    const g = await src.graph('default', 300, 1)
    const ids = g.nodes.map((n) => n.id)
    expect(ids[0]).toBe('accountant')
    expect(g.nodes.find((n) => n.id === 'accountant')?.mentions).toBe(2)
    expect(ids).not.toContain('daily-log')
    expect(ids.some((i) => /^\d{4}-/.test(i))).toBe(false)
    expect(g.edges).toContainEqual({ source: 'accountant', target: 'anna', weight: 1 })
    expect((await src.entity('default', 'Accountant')).mentions).toBe(2)
    expect((await src.items('default', { entityId: 'accountant' })).total).toBe(2)
  })

  it('daily logs as documents and the daily-log call', async () => {
    const r = await src.dailyLog('default', null)
    expect(r.dates).toEqual([today, '2026-01-02'])
    expect(r.log?.date).toBe(today)
    expect(r.log?.entries.map((e) => e.kind)).toEqual(['entry', 'digest'])
    expect(r.log?.entries[0].time).toMatch(/^\d\d:\d\d$/)
    expect((await src.dailyLog('default', '2026-01-02')).log?.entries.map((e) => e.content)).toEqual(['Stocktaking'])
  })

  it('search uses FTS: strict first, accent-folded, then relaxed', async () => {
    const strict = await src.items('default', { q: 'accountant costs' })
    expect(strict.items.map((i) => i.text)).toEqual(['The accountant costs 40 thousand dollars a month'])
    const relaxed = await src.items('default', { q: 'accountant zzzzz' })
    expect(relaxed.total).toBe(2)
    expect((await src.items('default', { type: 'hot' })).items.map((i) => i.type)).toEqual(['hot'])
    expect(ftsTokens('a OR b-c "x"')).toEqual(['"a"*', '"or"*', '"b"*', '"c"*', '"x"*'])
  })

  it('read-only: the DB mtime and size are unchanged and a write throws', async () => {
    const f = nissoDbPath(home as string)
    const before = fs.statSync(f)
    await src.stats('default')
    await src.graph('default', 300, 1)
    await src.items('default', { q: 'oven' })
    const after = fs.statSync(f)
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs])
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(f, { readOnly: true })
    expect(() => db.exec("INSERT INTO meta(key, value) VALUES ('x', 'y')")).toThrow(/readonly/)
    db.close()
  })

  it('missing DB gives empty stats, not an error; bad bank names are refused', async () => {
    const s = await src.stats('p1')
    expect(s).toMatchObject({ memories: 0, documents: 0, pending: 0 })
    expect(await src.dailyLog('p1', null)).toEqual({ dates: [], log: null })
    expect((await src.timeseries('p1', '30d')).length).toBe(30)
    await expect(src.stats('../x')).rejects.toThrow()
    expect(nissoEmbedderStatus(join(home as string, 'profiles', 'p1'))).toBeNull()
  })

  it('timeseries buckets per day by tier', async () => {
    const b = await src.timeseries('default', '30d')
    expect(b.at(-1)?.time).toBe(today)
    expect(b.at(-1)?.counts).toMatchObject({ hot: 1, warm: 1 })
  })
})

describe.skipIf(!fts5Python())('who taught a memory', () => {
  const memories = [{ content: 'The bakery is closed on Monday' }, { content: 'Anna wants it with oat milk', author: 'share-0123456789abcdef' }]
  const make = () => pythonStoreHome({ memories, logs: [{ content: 'Stocktaking', date: today }] }) as string
  const authors = async (home: string, q?: string) =>
    Object.fromEntries((await nissoViewSource({ profileDir: () => home }).items('default', { q })).items.map((i) => [i.text, i.author]))

  it('names the share, and null for the owner', async () => {
    const home = make()
    expect(await authors(home)).toMatchObject({ 'The bakery is closed on Monday': null, 'Anna wants it with oat milk': 'share-0123456789abcdef' })
    expect(await authors(home, 'anna')).toEqual({ 'Anna wants it with oat milk': 'share-0123456789abcdef' })
  })

  it('reads a version 1 database, which has no authors', async () => {
    const home = make()
    const db = new DatabaseSync(nissoDbPath(home))
    db.exec('ALTER TABLE memories DROP COLUMN author; ALTER TABLE daily_logs DROP COLUMN author; PRAGMA user_version = 1')
    db.close()
    const view = nissoViewSource({ profileDir: () => home })
    expect(await authors(home)).toMatchObject({ 'The bakery is closed on Monday': null, 'Anna wants it with oat milk': null })
    expect(await authors(home, 'anna')).toEqual({ 'Anna wants it with oat milk': null })
    expect((await view.stats('default')).documents).toBe(1)
    expect((await view.dailyLog('default', null)).log?.entries.map((e) => e.content)).toEqual(['Stocktaking'])
  })
})

describe.skipIf(!fts5Python())('nissoDbId', () => {
  it('is the id the Python store gave the database', () => {
    const [a, b] = [1, 2].map(() => pythonStoreHome({}) as string)
    expect(nissoDbId(a)).toMatch(/^[0-9a-f]{32}$/)
    expect(nissoDbId(a)).toBe(nissoDbId(a))
    expect(nissoDbId(a)).not.toBe(nissoDbId(b))
  })

  it('is null without one', () => {
    const home = pythonStoreHome({}) as string
    const db = new DatabaseSync(nissoDbPath(home))
    db.exec("UPDATE meta SET value = 'x' WHERE key = 'db_id'")
    expect(nissoDbId(home)).toBeNull()
    db.exec("DELETE FROM meta WHERE key = 'db_id'")
    expect(nissoDbId(home)).toBeNull()
    db.close()
    expect(nissoDbId(join(home, 'nobody'))).toBeNull()
    fs.writeFileSync(nissoDbPath(home), '')
    expect(nissoDbId(home)).toBeNull()
  })
})
