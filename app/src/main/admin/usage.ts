import type { BotUsage } from '../../shared/admin'
import type { EngineHttp } from '../engine-api/http'
import { LocalizedError } from '../../shared/i18n/errors'

type Http = Pick<EngineHttp, 'get'>

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
/** The provider's real cost when it reports one, else the engine's estimate (0 when neither exists). */
const costOf = (actual: unknown, estimated: unknown): number => (num(actual) > 0 ? num(actual) : num(estimated))

/** Shapes one `GET /api/analytics/usage` answer (hermes_cli/web_routers/analytics.py) into a bot's row. */
function shape(profile: string, body: unknown): BotUsage {
  const b = rec(body)
  const totals = rec(b.totals)
  const daily = (Array.isArray(b.daily) ? b.daily : []).map(rec).map((d) => ({
    date: typeof d.day === 'string' ? d.day : '',
    tokens: num(d.input_tokens) + num(d.output_tokens),
    costUsd: costOf(d.actual_cost, d.estimated_cost)
  }))
  const tools = Array.isArray(b.tools) ? b.tools.map(rec) : []
  return {
    profile,
    sessions: num(totals.total_sessions),
    toolCalls: tools.reduce((n, t) => n + num(t.count), 0),
    tokens: num(totals.total_input) + num(totals.total_output),
    costUsd: costOf(totals.total_actual_cost, totals.total_estimated_cost),
    daily: daily.filter((d) => d.date)
  }
}

/** Per-bot usage from the engine's analytics, one call per profile; a failing profile is marked, never fatal. */
export function createUsage(http: Http) {
  async function usage(days: 7 | 30): Promise<BotUsage[]> {
    if (days !== 7 && days !== 30) throw new LocalizedError('admin.invalidPeriod')
    const r = await http.get<{ profiles?: { name?: unknown }[] }>('/api/profiles')
    const names = (r?.profiles ?? []).map((p) => (typeof p?.name === 'string' ? p.name : '')).filter(Boolean)
    const settled = await Promise.allSettled(names.map((profile) => http.get<unknown>('/api/analytics/usage', { days, profile })))
    return settled.map((s, i): BotUsage =>
      s.status === 'fulfilled' ? shape(names[i], s.value) : { profile: names[i], sessions: 0, toolCalls: 0, tokens: 0, costUsd: 0, daily: [], failed: true }
    )
  }
  return { usage }
}
