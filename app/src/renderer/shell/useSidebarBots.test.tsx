import { act, renderHook, waitFor } from '@testing-library/react'
import type { InboxItem } from '../../shared/inbox'
import { mockChatApi } from '../chat/testApi'
import { useBotSessions, useSidebarBots } from './useSidebarBots'

const BOTS = [
  { name: 'default', displayName: 'Nisso', state: 'idle' },
  { name: 'ember', displayName: 'Ember', state: 'working' },
  { name: 'nim', displayName: 'Nim', state: 'idle' }
]
const todo = (who: string): InboxItem => ({ key: `kanban:b:${who}`, kind: 'blocked', title: 't', who, at: 1 })

function setup(hiddenBots: string[] = [], bots = BOTS) {
  const m = mockChatApi({ title: null })
  const state = { hiddenBots }
  const extra = {
    bots: vi.fn(async () => bots),
    getAppPrefs: vi.fn(async () => ({ ...state })),
    setAppPrefs: vi.fn(async (p: { hiddenBots: string[] }) => Object.assign(state, p)),
    sessions: vi.fn(async (_q: unknown): Promise<unknown[]> => [])
  }
  Object.assign(m.api, extra)
  return { ...m, api: m.api as typeof m.api & typeof extra, state }
}

test('the main bot (default) is the first bot; a bot not in hiddenBots (a new one) is visible', async () => {
  setup(['nim'])
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.bots.map((b) => b.name)).toEqual(['default', 'ember'])
  expect(result.current.bots[0].displayName).toBe('Nisso')
  expect(result.current.hiddenCount).toBe(1)
  expect(result.current.all).toHaveLength(3)
})

test('hiding and showing a bot is persisted through the app prefs', async () => {
  const m = setup()
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  act(() => result.current.setBotHidden('ember', true))
  expect(result.current.bots.map((b) => b.name)).toEqual(['default', 'nim'])
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: ['ember'] })
  act(() => result.current.setBotHidden('ember', false))
  expect(result.current.bots).toHaveLength(3)
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: [] })
})

test('a stored hidden list survives a remount', async () => {
  setup(['ember', 'nim'])
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.bots.map((b) => b.name)).toEqual(['default'])
  expect(result.current.hiddenCount).toBe(2)
})

test('waiting flags come from the inbox to-dos, also for hidden bots', async () => {
  setup(['nim'])
  const { result } = renderHook(() => useSidebarBots([todo('nim'), todo('ember')]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.bots.find((b) => b.name === 'ember')?.waiting).toBe(true)
  expect(result.current.hiddenWaiting).toBe(true)
  expect(result.current.all.find((b) => b.name === 'nim')?.waiting).toBe(true)
})

test('no to-do means no flag', async () => {
  setup()
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.all.every((b) => !b.waiting)).toBe(true)
  expect(result.current.hiddenWaiting).toBe(false)
})

test('useBotSessions loads lazily and keeps the newest 5', async () => {
  const m = setup()
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, title: `T${i}`, preview: null, lastActive: 100 - i, source: 'desktop', profile: 'ember' }))
  m.api.sessions.mockResolvedValue(rows)
  const { result, rerender } = renderHook(({ on }) => useBotSessions('ember', on), { initialProps: { on: false } })
  expect(m.api.sessions).not.toHaveBeenCalled()
  rerender({ on: true })
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.recent.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4'])
  expect(result.current.total).toBe(8)
  expect(m.api.sessions).toHaveBeenCalledWith({ profile: 'ember', offset: 0 })
})

test('role is the first sentence of the bot description, empty without one', async () => {
  const m = setup()
  Object.assign(m.api, {
    adminProfiles: vi.fn(async () => [
      { name: 'ember', displayName: 'Ember', isDefault: false, description: 'Chief of Staff, coordinates. A second sentence.' },
      { name: 'nim', displayName: 'Nim', isDefault: false, description: null }
    ])
  })
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.all.find((b) => b.name === 'ember')?.role).toBe('Chief of Staff, coordinates.'))
  expect(result.current.all.find((b) => b.name === 'nim')?.role).toBe('')
})

test('the main bot can be hidden like any bot', async () => {
  const m = setup(['default'])
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  expect(result.current.bots.map((b) => b.name)).toEqual(['ember', 'nim'])
  act(() => result.current.setBotHidden('default', false))
  expect(result.current.bots[0].name).toBe('default')
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: [] })
})

test('a paused or sleeping bot is flagged from the lifecycle', async () => {
  const m = setup()
  Object.assign(m.api, {
    botLifecycle: vi.fn(async () => [
      { name: 'ember', paused: true, pausedAt: 1, pausedJobs: [], gatewayRunning: false },
      { name: 'nim', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: false }
    ])
  })
  const { result } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.all.find((b) => b.name === 'ember')?.paused).toBe(true))
  expect(result.current.all.find((b) => b.name === 'ember')?.asleep).toBe(false)
  expect(result.current.all.find((b) => b.name === 'nim')?.asleep).toBe(true)
})

test('a bot hidden in another window disappears here too', async () => {
  const m = setup()
  let push: (p: { hiddenBots: string[] }) => void = () => {}
  const off = vi.fn()
  Object.assign(m.api, { onAppPrefs: vi.fn((cb: typeof push) => ((push = cb), off)) })
  const { result, unmount } = renderHook(() => useSidebarBots([]))
  await waitFor(() => expect(result.current.loaded).toBe(true))
  act(() => push({ hiddenBots: ['ember'] }))
  expect(result.current.bots.map((b) => b.name)).toEqual(['default', 'nim'])
  // The next toggle here builds on it.
  act(() => result.current.setBotHidden('nim', true))
  expect(m.api.setAppPrefs).toHaveBeenLastCalledWith({ hiddenBots: ['ember', 'nim'] })
  unmount()
  expect(off).toHaveBeenCalled()
})
