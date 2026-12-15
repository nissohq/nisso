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

  it('a compressed branch is one conversation; a sub-agent or /new after a compressed one is not', async () => {
    const rows: Record<string, object> = {
      s1: { id: 's1', parent_session_id: null, end_reason: 'compression' },
      b1: { id: 'b1', parent_session_id: 's1', _branched_from: 's1', end_reason: 'compression' },
      b2: { id: 'b2', parent_session_id: 'b1', _branched_from: 's1', end_reason: null },
      a1: { id: 'a1', parent_session_id: 's1', model_config: '{"_delegate_from":"s1"}', end_reason: null },
      r1: { id: 'r1', parent_session_id: 's1', _reset_from: 's1', end_reason: null }
    }
    const get = async (path: string): Promise<any> => rows[path.split('/').pop()!]
    expect(await sessionLineage(get, 'b2', 'default')).toEqual(['b2', 'b1'])
    expect(await sessionLineage(get, 'a1', 'default')).toEqual(['a1'])
    expect(await sessionLineage(get, 'r1', 'default')).toEqual(['r1'])
  })

  it('a local chat goes on after /new, as the engine lists and deletes it; a messaging one does not', async () => {
    const rows = (platform: string): Record<string, object> => ({
      s0: { id: 's0', parent_session_id: null, end_reason: 'session_reset', origin_json: JSON.stringify({ platform }) },
      r1: { id: 'r1', parent_session_id: 's0', _reset_from: 's0', end_reason: null, origin_json: JSON.stringify({ platform }) }
    })
    const get = (platform: string) => async (path: string): Promise<any> =>
      path === '/api/sessions' ? { sessions: [{ id: 'r1', ...(platform === 'local' ? { _lineage_ids: ['s0', 'r1'] } : {}) }] } : rows(platform)[path.split('/').pop()!]
    expect(await sessionLineage(get('local'), 'r1', 'default')).toEqual(['r1', 's0'])
    expect(await sessionLineage(get('local'), 's0', 'default')).toEqual(['s0', 'r1'])
    expect(await sessionLineage(get('telegram'), 'r1', 'default')).toEqual(['r1'])
    expect(await sessionLineage(get('telegram'), 's0', 'default')).toEqual(['s0'])
  })

  it('a session that was never compressed does not search; failures keep the id itself', async () => {
    const get = fake()
    expect(await sessionLineage(get, 'other', 'default')).toEqual(['other'])
    expect(get.mock.calls.some((c) => c[0] === '/api/sessions/search')).toBe(false)
    expect(await sessionLineage(vi.fn(async () => { throw new Error('down') }), 'x', 'default')).toEqual(['x'])
  })
})
