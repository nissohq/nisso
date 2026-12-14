// @vitest-environment node
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetCurrentEngineForTests, setCurrentEngine } from '../engine/current'
import type { Engine } from '../engine/types'
import { HindsightClient, readHindsightConfig, toMemory } from './client'

const cfg = async () => ({ apiUrl: 'http://hs', bankId: 'nisso-default' })
const fake = (body: unknown, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response)

afterEach(() => resetCurrentEngineForTests())

describe('HindsightClient', () => {
  it('reads the profile config, falling back to the root one', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hs-'))
    await mkdir(join(home, 'hindsight'), { recursive: true })
    await writeFile(join(home, 'hindsight', 'config.json'), JSON.stringify({ api_url: 'http://127.0.0.1:8888/', bank_id: 'nisso-default' }))
    expect(await readHindsightConfig('default', home)).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'nisso-default' })
    expect(await readHindsightConfig('nim', home)).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'nisso-default' })
  })

  it('maps stats, graph (drops edges to unknown nodes) and memories', async () => {
    const f = fake({ total_nodes: 3, total_links: 9, total_documents: 2, nodes_by_fact_type: { world: 2, observation: 1 }, last_memory_write_at: 'T', pending_operations: 1 })
    const c = new HindsightClient(cfg, f)
    expect(await c.stats('nisso-default')).toEqual({ memories: 3, links: 9, documents: 2, byType: { world: 2, experience: 0, observation: 1 }, lastWriteAt: 'T', pending: 1 })
    expect(f).toHaveBeenCalledWith('http://hs/v1/default/banks/nisso-default/stats', expect.anything())

    const g = new HindsightClient(cfg, fake({
      nodes: [{ data: { id: 'a', label: 'Anna', mentionCount: 10 } }, { data: { id: 'b', label: 'Nisso', mentionCount: 5 } }],
      edges: [{ data: { source: 'a', target: 'b', weight: 3 } }, { data: { source: 'a', target: 'zz', weight: 1 } }],
      total_entities: 99
    }))
    expect(await g.entityGraph('nisso-default', 300, 1)).toEqual({
      nodes: [{ id: 'a', label: 'Anna', mentions: 10 }, { id: 'b', label: 'Nisso', mentions: 5 }],
      edges: [{ source: 'a', target: 'b', weight: 3 }], totalEntities: 99
    })

    const lf = fake({ items: [{ id: 'm1', text: 'Anna likes coffee | When: 2026-11-24 | Involving: Anna (user)', fact_type: 'world', mentioned_at: '2026-11-24T10:00:00Z', entities: 'Anna, coffee' }], total: 1 })
    const l = new HindsightClient(cfg, lf)
    expect(await l.memories('nisso-default', { q: 'coffee', type: 'world', limit: 50 })).toEqual({
      items: [{ id: 'm1', text: 'Anna likes coffee', when: '2026-11-24', involving: 'Anna (user)', type: 'world', date: '2026-11-24T10:00:00Z', entities: ['Anna', 'coffee'] }],
      total: 1
    })
    expect((lf.mock.calls[0] as unknown[])[0]).toBe('http://hs/v1/default/banks/nisso-default/memories/list?type=world&q=coffee&limit=50&offset=0')
  })

  it('refuses odd bank or entity ids and says when the server is down', async () => {
    const c = new HindsightClient(cfg, fake({}))
    await expect(c.stats('../x')).rejects.toThrow('⟦hindsight.invalidBank⟧{}')
    await expect(c.entity('nisso-default', 'a/b')).rejects.toThrow('⟦common.invalidId⟧{}')
    const down = new HindsightClient(cfg, vi.fn(async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch)
    await expect(down.stats('nisso-default')).rejects.toThrow('⟦hindsight.unreachable⟧{}')
  })

  it('unreachable error is mode-specific', async () => {
    const refused = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const down = new HindsightClient(cfg, refused)
    await expect(down.stats('nisso-default')).rejects.toThrow('⟦hindsight.unreachable⟧{}')
    setCurrentEngine({ mode: 'builtin', owned: true } as unknown as Engine)
    await expect(down.stats('nisso-default')).rejects.toThrow('⟦hindsight.unreachableBuiltin⟧{}')
  })

  it('client maps buckets to counts (provider-neutral view types)', async () => {
  const c = new HindsightClient(cfg, fake({ buckets: [{ time: '2026-11-24', world: 5, experience: 1, observation: 2 }] }))
  expect(await c.timeseries('nisso-default', '30d')).toEqual([{ time: '2026-11-24', counts: { world: 5, experience: 1, observation: 2 } }])
})

it('toMemory keeps extra parts of the fact text', () => {
    expect(toMemory({ id: 'x', text: 'A | When: yesterday | B', fact_type: 'experience' }).text).toBe('A · B')
  })
})

describe('HindsightClient.retain', () => {
  it('posts {items, async:true} to the bank memories endpoint', async () => {
    const f = fake({})
    const items = [{ content: 'x', context: 'c', document_id: 'd', metadata: { a: 'b' } }]
    await new HindsightClient(cfg, f).retain('nisso-default', items)
    expect(f).toHaveBeenCalledWith('http://hs/v1/default/banks/nisso-default/memories', expect.objectContaining({ method: 'POST', body: JSON.stringify({ items, async: true }), signal: expect.any(AbortSignal) }))
  })
  it('rejects on a Hindsight error', async () => {
    await expect(new HindsightClient(cfg, fake({}, false)).retain('nisso-default', [{ content: 'x' }])).rejects.toThrow()
  })
})

describe('what an import needs', () => {
  it('facts: the text as the server has it, and when it was said', async () => {
    const text = 'A | When: yesterday | B'
    const f = fake({ items: [{ id: 'x', text, fact_type: 'world', mentioned_at: '2026-11-24T10:00:00Z', date: 'd' }, { id: 'y', text: 'C', date: 'd' }], total: 9 })
    expect(await new HindsightClient(cfg, f).facts('b', { type: 'world', limit: 200, offset: 400 })).toEqual({
      items: [{ id: 'x', text, date: '2026-11-24T10:00:00Z' }, { id: 'y', text: 'C', date: 'd' }], total: 9
    })
    expect((f.mock.calls[0] as unknown[])[0]).toBe('http://hs/v1/default/banks/b/memories/list?type=world&limit=200&offset=400')
  })
  it.each([{}, { items: [] }, { total: 1 }, { items: {}, total: 1 }, null])('facts: an answer that is no list is an error, not an empty bank: %j', async (body) => {
    await expect(new HindsightClient(cfg, fake(body)).facts('b', { type: 'world', limit: 200, offset: 0 })).rejects.toThrow('hindsight.badAnswer')
  })
  it('hasDocument: only 404 means no', async () => {
    const answer = (status: number) => new HindsightClient(cfg, vi.fn(async () => ({ ok: status < 400, status, json: async () => ({}) }) as unknown as Response)).hasDocument('b', 'import-1')
    expect([await answer(200), await answer(404)]).toEqual([true, false])
    await expect(answer(500)).rejects.toThrow('hindsight.http')
  })
})
