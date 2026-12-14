// Test-only fakes for the bot services: an in-memory engine admin, cron and prefs that log every call.
import { vi } from 'vitest'
import { AdminError } from '../admin/admin'
import type { PrefsData } from '../prefs'
import type { BotDeps } from './deps'

export interface FakeJob {
  id: string
  name: string
  profile: string
  enabled: boolean
  state: string
}

export function fakeDeps(over: { jobs?: FakeJob[]; profiles?: string[]; paused?: PrefsData['pausedBots']; hidden?: string[] } = {}) {
  const calls: string[] = []
  const jobs = over.jobs ?? []
  let data = { pausedBots: over.paused ?? {}, hiddenBots: over.hidden ?? [] } as unknown as PrefsData
  const profiles = over.profiles ?? ['default', 'sage', 'vesper']
  /** Gateway state the fake `/api/profiles` reports; stop/start change it (tests can pin it). */
  const running = new Set(profiles.filter((n) => n !== 'sage'))
  const ok = async () => undefined
  const admin = {
    profiles: vi.fn(async () => {
      calls.push('profiles')
      return profiles.map((name) => ({ name, displayName: name, isDefault: name === 'default', model: 'm', provider: 'p', skillCount: 3, description: null, gatewayRunning: running.has(name), hasAlias: true }))
    }),
    createProfile: vi.fn(async (body: Record<string, unknown>) => {
      calls.push('createProfile')
      return { name: String(body.name), path: `/h/profiles/${body.name}`, modelError: null as string | null, warnings: [] as string[] }
    }),
    deleteProfile: vi.fn(async (n: string) => {
      calls.push(`deleteProfile ${n}`)
      return { settlementPending: false, retryCommand: null as string | null }
    }),
    exportProfile: vi.fn(async (n: string, out: string) => {
      calls.push(`exportProfile ${n}`)
      return { archive: out }
    }),
    gatewayStart: vi.fn(async (n: string) => {
      calls.push(`gatewayStart ${n}`)
      running.add(n)
      return { already: false }
    }),
    gatewayStop: vi.fn(async (n: string, interrupt: boolean) => {
      calls.push(`gatewayStop ${n}${interrupt ? ' interrupt' : ''}`)
      running.delete(n)
    }),
    sessionCount: vi.fn(async () => 6),
    modelInfo: vi.fn(async () => ({ model: 'claude-opus-5-5', provider: 'anthropic', effectiveContextLength: 0, capabilities: {}, effort: 'medium' })),
    setModelEffort: vi.fn(async (e: string, p?: string) => {
      calls.push(`setModelEffort ${e} ${p}`)
      return { ok: true as const }
    }),
    toolsets: vi.fn(async () => [
      { name: 'web', label: 'Web', description: '', platformLabel: '', enabled: true, configured: true, tools: [] },
      { name: 'terminal', label: 'Terminal', description: '', platformLabel: '', enabled: true, configured: true, tools: [] },
      { name: 'browser', label: 'Browser', description: '', platformLabel: '', enabled: false, configured: true, tools: [] }
    ]),
    setToolset: vi.fn(async (n: string, on: boolean, p: string) => {
      calls.push(`setToolset ${n} ${on} ${p}`)
    }),
    skills: vi.fn(async () => [
      { name: 'a', description: '', category: null, enabled: true, locked: false, usage: 0, provenance: '' },
      { name: 'b', description: '', category: null, enabled: false, locked: false, usage: 0, provenance: '' }
    ]),
    mcpServers: vi.fn(async () => [
      { name: 'clarity', transport: 'http', url: null, command: null, enabled: true, tools: null, source: 'config', plugin: null },
      { name: 'gmail', transport: 'http', url: null, command: null, enabled: true, tools: null, source: 'config', plugin: null }
    ]),
    setMcpEnabled: vi.fn(async (n: string, on: boolean, p?: string) => {
      calls.push(`setMcpEnabled ${n} ${on} ${p}`)
    }),
    messagingPlatforms: vi.fn(async () => [
      { id: 'telegram', name: 'Telegram', description: '', docsUrl: null, enabled: true, configured: true, gatewayRunning: true, state: 'connected', errorMessage: null as string | null, envVars: [] as never[] }
    ]),
    updatePlatform: vi.fn(async (id: string, u: unknown, p: string) => {
      calls.push(`updatePlatform ${id} ${p}`)
    }),
    testPlatform: vi.fn(async () => ({ ok: true, message: '' }))
  }
  const cron = {
    cronJobs: vi.fn(async (p?: string) => {
      calls.push(`cronJobs ${p}`)
      return jobs.map((j) => ({ ...j })) as never
    }),
    cronPause: vi.fn(async (id: string, p?: string) => {
      calls.push(`cronPause ${id} ${p}`)
      const j = jobs.find((x) => x.id === id)
      if (!j) throw new AdminError('notfound', 'common.notFound')
      j.enabled = false
      j.state = 'paused'
    }),
    cronResume: vi.fn(async (id: string, p?: string) => {
      calls.push(`cronResume ${id} ${p}`)
      const j = jobs.find((x) => x.id === id)
      if (!j) throw new AdminError('notfound', 'common.notFound')
      j.enabled = true
      j.state = 'scheduled'
    }),
    cronCreate: vi.fn(async (input: { name?: string }, p?: string) => {
      calls.push(`cronCreate ${input.name} ${p}`)
      return { id: 'new' } as never
    })
  }
  const prefs = {
    get: () => data,
    set: vi.fn((patch: Partial<PrefsData>) => {
      data = { ...data, ...patch }
    })
  }
  const guard = vi.fn(ok)
  const deps: BotDeps = { admin: admin as never, cron: cron as never, prefs: prefs as never, guard, now: () => 1_000, sleep: async () => {} }
  return { deps, admin, cron, prefs, guard, calls, jobs, running }
}
