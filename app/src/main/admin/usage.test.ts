// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { EngineHttpError } from '../engine-api/http'
import { createUsage } from './usage'

const day = (d: string, i: number, o: number, est: number, act = 0) => ({ day: d, input_tokens: i, output_tokens: o, estimated_cost: est, actual_cost: act, sessions: 1 })

function http(per: Record<string, unknown | Error>) {
  const get = vi.fn(async (path: string, q?: Record<string, unknown>) => {
    if (path === '/api/profiles') return { profiles: Object.keys(per).map((name) => ({ name })) }
    expect(path).toBe('/api/analytics/usage')
    const r = per[String(q?.profile)]
    if (r instanceof Error) throw r
    return r
  })
  return { http: { get } as never, get }
}

describe('usage', () => {
  it('aggregates per profile: sessions, tools, tokens, cost, daily', async () => {
    const { http: h, get } = http({
      nim: {
        daily: [day('2026-12-08', 100, 50, 0.5), day('2026-12-09', 10, 5, 0.25, 0.3)],
        totals: { total_sessions: 7, total_input: 110, total_output: 55, total_estimated_cost: 0.75, total_actual_cost: 0.3 },
        tools: [{ tool: 'terminal', count: 4 }, { tool: 'web', count: 3 }]
      }
    })
    const r = await createUsage(h).usage(7)
    expect(get).toHaveBeenCalledWith('/api/analytics/usage', { days: 7, profile: 'nim' })
    expect(r).toEqual([
      {
        profile: 'nim',
        sessions: 7,
        toolCalls: 7,
        tokens: 165,
        costUsd: 0.3,
        daily: [
          { date: '2026-12-08', tokens: 150, costUsd: 0.5 },
          { date: '2026-12-09', tokens: 15, costUsd: 0.3 }
        ]
      }
    ])
  })
  it('zero cost stays 0 (the UI shows a dash)', async () => {
    const { http: h } = http({ x: { daily: [day('2026-12-09', 1, 1, 0)], totals: { total_sessions: 1, total_input: 1, total_output: 1 }, tools: [] } })
    const [row] = await createUsage(h).usage(30)
    expect(row.costUsd).toBe(0)
  })
  it('one failing profile does not sink the rest', async () => {
    const { http: h } = http({
      ok: { daily: [], totals: { total_sessions: 2 }, tools: [] },
      bad: new EngineHttpError(500, '{}')
    })
    const r = await createUsage(h).usage(7)
    expect(r.map((x) => x.profile)).toEqual(['ok', 'bad'])
    expect(r[0].sessions).toBe(2)
    expect(r[1]).toMatchObject({ profile: 'bad', failed: true, sessions: 0, tokens: 0, daily: [] })
  })
  it('only 7 or 30 days', async () => {
    await expect(createUsage(http({}).http).usage(5 as never)).rejects.toThrow()
  })
})

describe('usage and shares', () => {
  it('still counts a share', async () => {
    const day0 = { daily: [], totals: { total_sessions: 2 }, tools: [] }
    const { http: h } = http({ default: day0, 'share-0123456789abcdef': day0 })
    expect((await createUsage(h).usage(7)).map((u) => u.profile)).toEqual(['default', 'share-0123456789abcdef'])
  })
})
