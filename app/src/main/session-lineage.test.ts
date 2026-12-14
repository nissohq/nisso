// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { sessionLineage } from './session-lineage'

// The chain from the bug report (state.db), plus its newest continuation and an unrelated branch.
const ROWS: Record<string, object> = {
  root: { id: 'root', parent_session_id: null, end_reason: 'compression' },
  mid: { id: 'mid', parent_session_id: 'root', end_reason: 'compression' },
  cur: { id: 'cur', parent_session_id: 'mid', end_reason: 'compression' },
  tip: { id: 'tip', parent_session_id: 'cur', end_reason: null },
  branch: { id: 'branch', parent_session_id: 'tip', end_reason: null, _branched_from: 'tip' },
  other: { id: 'other', parent_session_id: null, end_reason: null }
}

function fake(search: Record<string, string[]> = {}) {
  return vi.fn(async (path: string, q?: Record<string, unknown>): Promise<any> => {
    if (path === '/api/sessions/search') return { results: (search[String(q?.q)] ?? []).map((session_id) => ({ session_id })) }
    const id = decodeURIComponent(path.replace('/api/sessions/', ''))
    if (!ROWS[id]) throw new Error('404')
    return ROWS[id]
  })
}

describe('sessionLineage', () => {
  it('the tip reaches every compression ancestor', async () => {
    expect(await sessionLineage(fake(), 'tip', 'default')).toEqual(['tip', 'cur', 'mid', 'root'])
  })

  it('an older id finds the live tip through the id search and gets the whole chain', async () => {
    const get = fake({ cur: ['tip'] })
    expect((await sessionLineage(get, 'cur', 'nim')).sort()).toEqual(['cur', 'mid', 'root', 'tip'])
    expect(get).toHaveBeenCalledWith('/api/sessions/search', { q: 'cur', limit: 5, profile: 'nim' })
  })

  it('a search hit outside the chain is ignored; a branch is its own conversation', async () => {
    expect((await sessionLineage(fake({ mid: ['other'] }), 'mid', 'default')).sort()).toEqual(['mid', 'root'])
    expect(await sessionLineage(fake(), 'branch', 'default')).toEqual(['branch'])
  })

  it('a session that was never compressed does not search; failures keep the id itself', async () => {
    const get = fake()
    expect(await sessionLineage(get, 'other', 'default')).toEqual(['other'])
    expect(get.mock.calls.some((c) => c[0] === '/api/sessions/search')).toBe(false)
    expect(await sessionLineage(vi.fn(async () => { throw new Error('down') }), 'x', 'default')).toEqual(['x'])
  })
})
