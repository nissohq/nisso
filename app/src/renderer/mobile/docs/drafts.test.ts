import { createBridgeClient } from '../../../shared/bridge/client'
import type { DeviceAuth } from '../../../shared/bridge/device-auth'
import { localDrafts, MAX_DRAFT_BYTES, MAX_DRAFTS, type DraftStorage } from './drafts'

function memoryStorage(quota = Infinity): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  const used = () => [...map].reduce((n, [k, v]) => n + k.length + v.length, 0)
  return {
    map,
    get length() {
      return map.size
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (used() - (map.get(k)?.length ?? 0) + k.length + v.length > quota) throw new DOMException('full', 'QuotaExceededError')
      map.set(k, v)
    },
    removeItem: (k: string) => void map.delete(k)
  }
}

const draft = (text: string, at: number) => ({ text, baseHash: 'h', at })

test('a draft is kept under nisso.draft.<path> and read back', () => {
  const s = memoryStorage()
  const d = localDrafts(s)
  d.put('/a b/ñ.md', draft('text', 5))
  expect(s.map.has('nisso.draft./a b/ñ.md')).toBe(true)
  expect(d.get('/a b/ñ.md')).toEqual(draft('text', 5))
  d.drop('/a b/ñ.md')
  expect(d.get('/a b/ñ.md')).toBeNull()
})

test('at most 20 drafts: the oldest goes first, never the open one', () => {
  const s = memoryStorage()
  const d = localDrafts(s)
  for (let i = 0; i < MAX_DRAFTS; i++) d.put(`/d${i}.md`, draft(`t${i}`, 100 + i))
  // The open one's draft is older than all of them (it was based on an old hash): it stays, the oldest other goes.
  d.put('/open.md', draft('open', 1))
  expect(d.get('/open.md')?.text).toBe('open')
  expect(d.get('/d0.md')).toBeNull()
  expect(d.get('/d1.md')).not.toBeNull()
  d.put('/open.md', draft('open, more', 2))
  expect(d.get('/open.md')?.text).toBe('open, more')
  expect(d.get('/d1.md')).not.toBeNull()
  expect([...s.map.keys()].filter((k) => k.startsWith('nisso.draft.'))).toHaveLength(MAX_DRAFTS)
})

test('at most 4 MB of drafts: the oldest go to make room', () => {
  const s = memoryStorage()
  const d = localDrafts(s)
  const big = 'x'.repeat(MAX_DRAFT_BYTES / 2 / 3)
  d.put('/a.md', draft(big, 1))
  d.put('/b.md', draft(big, 2))
  d.put('/c.md', draft(big, 3))
  expect(d.get('/a.md')).toBeNull()
  expect(d.get('/b.md')).not.toBeNull()
  expect(d.get('/c.md')).not.toBeNull()
})

test('a full storage drops old drafts, and says so when that is not enough', () => {
  const s = memoryStorage(400)
  const d = localDrafts(s)
  d.put('/old.md', draft('o'.repeat(150), 1))
  d.put('/open.md', draft('n'.repeat(150), 2))
  expect(d.get('/old.md')).toBeNull()
  expect(() => d.put('/open.md', draft('n'.repeat(600), 3))).toThrow()
  // What was kept before stays.
  expect(d.get('/open.md')?.at).toBe(2)
})

test('unpairing leaves no draft', async () => {
  const s = memoryStorage()
  s.setItem('other', 'kept')
  const drafts = localDrafts(s)
  drafts.put('/a.md', draft('one', 1))
  drafts.put('/b.md', draft('two', 2))
  const auth: DeviceAuth = {
    load: async () => undefined,
    paired: () => true,
    deviceId: () => 'dev1',
    pair: async () => undefined,
    token: async () => 't',
    invalidate: () => undefined,
    forget: async () => undefined
  }
  const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as Response)
  const client = createBridgeClient({
    base: 'https://203.0.113.7',
    fetch: fetch as unknown as typeof globalThis.fetch,
    WebSocket: class {} as unknown as typeof WebSocket,
    client: { openExternal: async () => {}, copyText: async () => {} },
    auth,
    onUnauthorized: () => undefined,
    forgetLocal: () => drafts.clear()
  })
  await client.unpair!()
  expect(drafts.get('/a.md')).toBeNull()
  expect(drafts.get('/b.md')).toBeNull()
  expect(s.getItem('other')).toBe('kept')
})

test('the other drafts are read once, not again at every save', () => {
  const s = memoryStorage()
  for (let i = 0; i < 5; i++) s.setItem(`nisso.draft./d${i}.md`, JSON.stringify(draft(`t${i}`, i)))
  const getItem = vi.spyOn(s, 'getItem')
  const d = localDrafts(s)
  d.put('/open.md', draft('a', 10))
  const first = getItem.mock.calls.length
  expect(first).toBe(5)
  for (let i = 0; i < 10; i++) d.put('/open.md', draft(`a${i}`, 11 + i))
  // Another store of the same page shares what is known.
  localDrafts(s).put('/other.md', draft('b', 30))
  expect(getItem.mock.calls.length).toBe(first)
  d.drop('/d0.md')
  expect(s.map.has('nisso.draft./d0.md')).toBe(false)
})
