import { act, renderHook, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { useBotOverview } from './useBotOverview'

const BOTS = [
  { name: 'vesper', displayName: 'Vesper', state: 'working' as const, task: 'Search Console' },
  { name: 'mira', displayName: 'Mira', state: 'idle' as const }
]

function api(over: Record<string, unknown> = {}) {
  const a = {
    bots: vi.fn(async () => BOTS),
    botLifecycle: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    adminSkills: vi.fn(async () => []),
    adminMessagingPlatforms: vi.fn(async () => []),
    adminMcpServers: vi.fn(async () => []),
    adminToolsets: vi.fn(async () => []),
    adminEnvKeys: vi.fn(async () => []),
    allowlistGet: vi.fn(async () => []),
    usage: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    adminSoul: vi.fn(async () => ({ content: 'x', exists: true })),
    adminProfiles: vi.fn(async () => []),
    ...over
  }
  window.nisso = a as unknown as NissoApi
  return a
}

test('loads every source for the bot and derives the overview', async () => {
  const a = api({ adminSkills: vi.fn(async () => [{ name: 's', description: '', category: null, enabled: true, locked: false, usage: 1, provenance: 'x' }]) })
  const { result } = renderHook(() => useBotOverview('vesper'))
  await waitFor(() => expect(result.current.data).not.toBeNull())
  expect(a.cronJobs).toHaveBeenCalledWith('vesper')
  expect(a.sessions).toHaveBeenCalledWith({ profile: 'vesper' })
  expect(result.current.data?.now[0].title).toBe('Search Console')
  expect(result.current.data?.does.some((r) => r.kind === 'skills')).toBe(true)
  expect(result.current.failed).toBe(false)
})

test('one failing source marks it partial, the rest stays', async () => {
  api({ cronJobs: vi.fn(async () => Promise.reject(new Error('x'))) })
  const { result } = renderHook(() => useBotOverview('vesper'))
  await waitFor(() => expect(result.current.data).not.toBeNull())
  expect(result.current.data?.partial).toBe(true)
  expect(result.current.data?.now).toHaveLength(1)
})

test('a fresh bot: 404s and no usage row are empty data, not "Some data did not load"', async () => {
  api({
    allowlistGet: vi.fn(async () => Promise.reject(new Error("Error invoking remote method 'nisso:allowlistGet': EngineHttpError: Engine HTTP 404"))),
    adminEnvKeys: vi.fn(async () => Promise.reject(new Error('[notfound] Not found.'))),
    usage: vi.fn(async () => [{ profile: 'mira', sessions: 3, toolCalls: 1, tokens: 9, costUsd: 0, daily: [] }])
  })
  const { result } = renderHook(() => useBotOverview('vesper'))
  await waitFor(() => expect(result.current.data).not.toBeNull())
  expect(result.current.data?.partial).toBe(false)
  expect(result.current.data?.week).toEqual({ turns: 0, tokens: 0, toolCalls: 0, cost: null })
})

test('only inbox items of this bot that count are listed', async () => {
  api({
    inbox: vi.fn(async () => [
      { key: 'k1', kind: 'blocked', title: 'Mine', who: 'vesper', at: 1 },
      { key: 'k2', kind: 'blocked', title: 'Other', who: 'mira', at: 1 }
    ])
  })
  const { result } = renderHook(() => useBotOverview('vesper'))
  await waitFor(() => expect(result.current.data).not.toBeNull())
  expect(result.current.data?.now.map((r) => r.title)).toEqual(['Search Console', 'Mine'])
})

test('two quick name changes: only the last answer stays', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const a = api({
    cronJobs: vi.fn(async (name: string) => {
      if (name === 'vesper') await gate // the stale answer arrives last
      return name === 'vesper' ? [{ id: 'v', name: 'FromVerdict', prompt: '', schedule: { kind: '', expr: '', display: '' }, schedule_display: '', enabled: true, next_run_at: null, last_run_at: null }] : []
    })
  })
  const { result, rerender } = renderHook(({ n }) => useBotOverview(n), { initialProps: { n: 'vesper' } })
  rerender({ n: 'mira' })
  await waitFor(() => expect(result.current.data).not.toBeNull())
  await act(async () => {
    release()
    await Promise.resolve()
  })
  expect(a.cronJobs).toHaveBeenCalledWith('mira')
  expect(result.current.data?.does.map((r) => r.title)).not.toContain('FromVerdict')
  expect(result.current.data?.does[0].title).toBe('No scheduled jobs yet.')
})
