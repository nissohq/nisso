import { describe, expect, it, vi } from 'vitest'
import { forgetHindsight, hindsightGuestMemories, isHindsightMemory, type GuestBanks } from './hindsight-memories'

function banks(docs: Record<string, { id: string; date: string | null; facts: string[] }[]>): GuestBanks & { forgotten: string[] } {
  const forgotten: string[] = []
  return {
    forgotten,
    taggedDocuments: vi.fn(async (bank: string, tag: string) => (tag === 'share-s1' ? (docs[bank] ?? []).map(({ id, date }) => ({ id, date })) : [])),
    documentFacts: vi.fn(async (bank: string, id: string) => (docs[bank] ?? []).find((d) => d.id === id)!.facts.map((text, i) => ({ id: `${id}-${i}`, text }))),
    forgetDocument: vi.fn(async (bank: string, id: string) => void forgotten.push(`${bank}/${id}`))
  }
}

const DOCS = {
  kira: [{ id: 'a-1', date: '2026-12-10T09:00:00Z', facts: ['Anna is lactose intolerant.', 'Anna asks for oat milk.'] }, { id: 'a-2', date: '2026-12-12T09:00:00Z', facts: [] }],
  mira: [{ id: 'b-1', date: '2026-12-11T09:00:00Z', facts: ['Anna comes on Saturday.'] }]
}

describe('what a guest taught, with Hindsight', () => {
  it('one per conversation, newest first; one with nothing learnt yet is left out', async () => {
    expect(await hindsightGuestMemories(banks(DOCS), ['kira', 'mira'], 's1')).toEqual([
      { id: 'hb-1', text: 'Anna comes on Saturday.', date: '2026-12-11', kind: 'memory' },
      { id: 'ha-1', text: 'Anna is lactose intolerant.\nAnna asks for oat milk.', date: '2026-12-10', kind: 'memory' }
    ])
    expect(await hindsightGuestMemories(banks(DOCS), ['kira'], 'other')).toEqual([])
  })
  it('a Hindsight that does not answer is an error, not nothing', async () => {
    const down = { ...banks(DOCS), taggedDocuments: vi.fn(async () => { throw new Error('ECONNREFUSED') }) }
    await expect(hindsightGuestMemories(down, ['kira'], 's1')).rejects.toThrow('sharing.memoryUnreadable')
    await expect(forgetHindsight(down, ['kira'], 's1', 'all')).rejects.toThrow('sharing.forgetFailed')
  })
  it('forgets one conversation, or all of them in every bank', async () => {
    const one = banks(DOCS)
    await forgetHindsight(one, ['kira', 'mira'], 's1', 'hb-1')
    expect(one.forgotten).toEqual(['mira/b-1'])
    const all = banks(DOCS)
    await forgetHindsight(all, ['kira', 'mira'], 's1', 'all')
    expect(all.forgotten).toEqual(['kira/a-1', 'kira/a-2', 'mira/b-1'])
  })
  it("tells its ids from Nisso's", () => {
    expect([isHindsightMemory('ha-1'), isHindsightMemory('m12'), isHindsightMemory('l3')]).toEqual([true, false, false])
  })
})
