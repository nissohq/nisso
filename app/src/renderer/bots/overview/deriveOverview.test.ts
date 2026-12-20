import type { AdminSkill, EnvKey, McpServer, Toolset } from '../../../shared/admin'
import type { CronJob } from '../../../shared/cron'
import type { InboxItem } from '../../../shared/inbox'
import { deriveOverview, type OverviewInput } from './deriveOverview'

const NOW = new Date(2026, 11, 9, 14, 0).getTime()
const ts = (m: number, d: number, h = 8) => new Date(2026, m, d, h, 0).getTime() / 1000

const job = (p: Partial<CronJob>): CronJob =>
  ({ id: 'j', name: 'Job', prompt: 'p', schedule: { kind: 'cron', expr: '', display: '' }, schedule_display: 'daily at 7:00', enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null, profile: 'vesper', profile_name: 'Vesper', is_default_profile: false, ...p }) as CronJob
const skill = (name: string, usage: number, enabled = true): AdminSkill => ({ name, description: '', category: null, enabled, locked: false, usage, provenance: 'bundled' })
const mcp = (name: string, exclude: string[] = []): McpServer => ({ name, transport: 'stdio', url: null, command: 'x', enabled: true, tools: exclude.length ? { include: null, exclude } : null, source: 'config', plugin: null })
const toolset = (name: string, enabled: boolean, configured = true): Toolset => ({ name, label: `${name} (English)`, description: '', platformLabel: '', enabled, configured, tools: [] })
const key = (k: string, isSet = true): EnvKey => ({ key: k, isSet, redacted: '', description: '', url: null, category: '', isPassword: true, custom: false, advanced: false, provider: '' })
const ask = (): InboxItem => ({ key: 'kanban:b:t1', kind: 'blocked', title: 'Fix the schema markup', who: 'vesper', at: 1 })

function vesper(over: Partial<OverviewInput> = {}): OverviewInput {
  return {
    bot: { name: 'vesper', displayName: 'Vesper', state: 'working', task: 'Search Console errors', lastActive: NOW / 1000 - 12 * 60 },
    waiting: [ask()],
    cron: [
      job({ id: 'a', name: 'Weekly SEO-report', schedule_display: 'Mondays 8:00', next_run_at: ts(11, 14), last_run_at: ts(11, 7), latest_execution: { id: 'e', status: 'completed', claimed_at: null, error: null } }),
      job({ id: 'b', name: 'Search Console errors', last_run_at: ts(11, 9, 7), latest_execution: { id: 'e', status: 'completed', claimed_at: null, error: null } })
    ],
    skills: [skill('visual-check', 9), skill('diagram-maker', 8), skill('seo-audit', 5), skill('x', 1), skill('y', 0), skill('off', 99, false)],
    mcp: [mcp('clarity', ['logout']), mcp('gmail')],
    toolsets: [toolset('browser', true), toolset('image_gen', true, false), toolset('terminal', false)],
    keys: [key('GOOGLE_API_KEY'), key('SERPAPI_KEY'), key('CLARITY_TOKEN'), key('UNSET', false)],
    allowlist: ['git status', 'npm run build', 'npx lighthouse', 'curl -I'],
    usage: { profile: 'vesper', sessions: 96, toolCalls: 240, tokens: 610_000, costUsd: 5.8, daily: [] },
    sessions: [
      { id: 's1', title: 'Old', preview: null, lastActive: 10, source: 'gui', profile: 'vesper' },
      { id: 's2', title: 'New', preview: null, lastActive: 30, source: 'gui', profile: 'vesper' }
    ],
    soul: '# Vesper',
    profile: { description: 'SEO and technical check', model: 'claude-sonnet-5' },
    life: { name: 'vesper', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true },
    nowMs: NOW,
    ...over
  }
}

test('a full bot gives the rows of the Overview mock', () => {
  const o = deriveOverview(vesper())
  expect(o.partial).toBe(false)
  expect(o.now.map((r) => [r.kind, r.title])).toEqual([['task', 'Search Console errors'], ['waiting', 'Fix the schema markup']])
  expect(o.now[0].sub).toBe('12 min ago')
  expect(o.now[1].action).toEqual({ label: 'Answer', target: { inbox: 'kanban:b:t1' } })

  expect(o.does.map((r) => r.title)).toEqual(['Weekly SEO-report', 'Search Console errors', '5 skills on'])
  expect(o.does[0].sub).toBe('Mondays 8:00 · next: Dec 14')
  expect(o.does[0].badge).toEqual({ text: '✓ Dec 7', tone: 'ok' })
  expect(o.does[1].badge).toEqual({ text: '✓ today 7:00 AM', tone: 'ok' })
  expect(o.does[2].sub).toBe('visual-check, diagram-maker, seo-audit, …')

  // Hungarian toolset names, never the engine's English labels
  // No channel rows: messaging channels are gone from the app.
  expect(o.reaches.map((r) => r.title)).toEqual(['MCP: clarity, gmail', 'Browser, Image generation', '3 keys set'])
  expect(o.reaches[0].sub).toBe('clarity: logout excluded')
  expect(o.reaches[1].sub).toBe('2 toolsets on')
  expect(o.reaches[1].badge).toEqual({ text: 'Image generation: key missing', tone: 'warn' })
  expect(o.reaches[2].sub).toBe('GOOGLE_API_KEY, SERPAPI_KEY, CLARITY_TOKEN')

  expect(o.asksBefore[0].title).toBe('Runs commands only with approval')
  expect(o.asksBefore[0].sub).toBe('except 4 always allowed: git status, npm run build, …')
  expect(o.asksBefore[1].title).toBe('Never: clarity › logout')

  expect(o.week).toEqual({ turns: 96, tokens: 610_000, toolCalls: 240, cost: 5.8 })
  expect(o.recent.map((r) => r.id)).toEqual(['s2', 's1'])
  expect(o.setup).toBeNull()
})

test('a failed last run is a red cross', () => {
  const o = deriveOverview(vesper({ cron: [job({ last_run_at: ts(11, 7), latest_execution: { id: 'e', status: 'failed', claimed_at: null, error: 'x' } })] }))
  expect(o.does[0].badge).toEqual({ text: '✗ Dec 7', tone: 'danger' })
})

test('a bot already in use (used this week) gets no checklist even with an empty SOUL', () => {
  const o = deriveOverview(vesper({ bot: { name: 'nim', displayName: 'Nim', state: 'idle' }, waiting: [], cron: [], soul: '', sessions: [] }))
  expect(o.setup).toBeNull()
})

test('Nim: nothing set up gives the six setup steps (BotCreate-12), no channel, and the empty-state rows', () => {
  const o = deriveOverview(
    vesper({
      bot: { name: 'nim', displayName: 'Nim', state: 'idle' },
      waiting: [],
      cron: [],
      skills: [],
      mcp: [],
      toolsets: [],
      keys: [],
      soul: '',
      sessions: [],
      usage: null
    })
  )
  expect(o.setup?.map((s) => [s.label, s.done])).toEqual([
    ['Name and role', true],
    ['Standing instructions', false],
    ['Model', true],
    ['Tools', false],
    ['Scheduled job', false],
    ['First conversation', false]
  ])
  expect(o.does[0].title).toBe('No scheduled jobs yet.')
  expect(o.reaches).toEqual([])
  expect(o.now).toEqual([])
})

test('paused: a paused row, and every routine says paused', () => {
  const o = deriveOverview(vesper({ bot: { name: 'sage', displayName: 'Sage', state: 'idle' }, waiting: [], life: { name: 'sage', paused: true, pausedAt: ts(11, 8) * 1000, pausedJobs: ['a'], gatewayRunning: false } }))
  expect(o.now[0].kind).toBe('paused')
  expect(o.now[0].sub).toBe('since Dec 8')
  expect(o.does.filter((r) => r.kind === 'routine').every((r) => r.badge?.text === 'paused' && r.badge.paused)).toBe(true)
})

test('a stuck bot shows its blocked task', () => {
  const o = deriveOverview(vesper({ bot: { name: 'default', displayName: 'Nisso', state: 'stuck', task: 'Meta ad account' }, waiting: [] }))
  expect(o.now[0]).toMatchObject({ kind: 'task', title: 'Meta ad account', badge: { text: 'stuck', tone: 'danger' } })
})

test('a source that failed (null) makes it partial, the other rows stay', () => {
  const o = deriveOverview(vesper({ cron: null, keys: null }))
  expect(o.partial).toBe(true)
  expect(o.does.map((r) => r.kind)).toEqual(['skills'])
  expect(o.reaches.some((r) => r.kind === 'mcp')).toBe(true)
  expect(o.reaches.some((r) => r.kind === 'keys')).toBe(false)
  expect(o.setup).toBeNull()
})

test('a failed usage row is no week, but not "missing data"', () => {
  const o = deriveOverview(vesper({ usage: { profile: 'vesper', sessions: 0, toolCalls: 0, tokens: 0, costUsd: 0, daily: [], failed: true } }))
  expect(o.week).toBeNull()
  expect(o.partial).toBe(false)
})

test('a just-created bot with a routine still gets the checklist; the routine row carries its job', () => {
  const fresh = vesper({ bot: { name: 'piper', displayName: 'piper', state: 'idle' }, waiting: [], sessions: [], justCreated: true })
  const o = deriveOverview(fresh)
  expect(o.setup?.map((s) => s.key)).toEqual(['role', 'soul', 'model', 'tools', 'routine', 'chat'])
  expect(o.setup?.find((s) => s.key === 'routine')).toMatchObject({ done: true, sub: 'Weekly SEO-report · Mondays 8:00', job: { id: 'a', profile: 'vesper' } })
  expect(o.setup?.find((s) => s.key === 'chat')?.done).toBe(false)
  // the same bot, not just created and fully set up: no checklist
  expect(deriveOverview({ ...fresh, justCreated: false }).setup).toBeNull()
})

test('a routine shows its schedule in words, never the raw cron expression', () => {
  const o = deriveOverview(vesper({ cron: [job({ schedule: { kind: 'cron', expr: '0 8 * * *', display: '0 8 * * *' }, schedule_display: '0 8 * * *' })] }))
  expect(o.does[0].sub).toBe('daily at 8:00 AM')
})
