import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NissoApi } from '../../shared/ipc'
import { buildGroups, EMPTY_SOURCES, useQuickSearch } from './useQuickSearch'

const bots = [
  { name: 'ember', displayName: 'Ember' },
  { name: 'mira', displayName: 'Mira' }
]

describe('buildGroups', () => {
  it('matches without accents or case on local sources', () => {
    const g = buildGroups('EMBER', { ...EMPTY_SOURCES, bots, cron: [{ id: 'j', name: 'Nightly backup', prompt: '', profile: 'mira' } as never] })
    expect(g.find((x) => x.id === 'bot')!.items[0].title).toBe('Ember')
    expect(buildGroups('nightly', { ...EMPTY_SOURCES, cron: [{ id: 'j', name: 'Nightly backup', prompt: '', profile: 'mira' } as never] })[0].items[0].title).toBe('Nightly backup')
    expect(buildGroups('HOME', EMPTY_SOURCES)[0].items[0].title).toBe('Home')
    expect(buildGroups('project', EMPTY_SOURCES)).toEqual([])
    expect(buildGroups('project', { ...EMPTY_SOURCES, hasProjects: true })[0].items.map((i) => i.title)).toEqual(['Projects'])
  })

  it('caps every group at 5 and drops empty ones', () => {
    const tasks = Array.from({ length: 9 }, (_, i) => ({ board: 'main', id: `t${i}`, title: `Test ${i}`, assignee: null }))
    const g = buildGroups('test', { ...EMPTY_SOURCES, tasks })
    expect(g).toHaveLength(1)
    expect(g[0].items).toHaveLength(5)
    expect(buildGroups('', EMPTY_SOURCES)).toEqual([])
  })
})

describe('useQuickSearch', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function api() {
    return {
      botProfiles: vi.fn(async () => bots),
      cronJobs: vi.fn(async () => []),
      boards: vi.fn(async () => [{ slug: 'main', name: 'Main', total: 1 }]),
      board: vi.fn(async () => ({ columns: [{ name: 'ready', tasks: [{ id: 't1', title: 'Send invoice', assignee: 'mira', status: 'ready' }] }] })),
      sessions: vi.fn(async ({ profile }: { profile: string }) => [{ id: `s-${profile}`, title: 'Old conversation', preview: null, lastActive: 1, source: null, profile }]),
      searchFiles: vi.fn(async () => [{ path: '/a/b/plan.md', name: 'plan.md' }])
    } as unknown as NissoApi & { sessions: ReturnType<typeof vi.fn>; searchFiles: ReturnType<typeof vi.fn> }
  }

  it('debounces sessions by 200 ms and fans out per profile', async () => {
    const a = api()
    const { result } = renderHook(() => useQuickSearch('older', a))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(a.sessions).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199)
    })
    expect(a.sessions).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2)
    })
    expect(a.sessions).toHaveBeenCalledTimes(2)
    expect(a.sessions).toHaveBeenCalledWith({ profile: 'mira', q: 'older' })
    expect(result.current.find((g) => g.id === 'session')!.items).toHaveLength(2)
  })

  it('only the last keystroke searches', async () => {
    const a = api()
    const { rerender } = renderHook(({ q }) => useQuickSearch(q, a), { initialProps: { q: 'r' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    rerender({ q: 'reg' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(a.searchFiles).toHaveBeenCalledTimes(1)
    expect(a.searchFiles).toHaveBeenCalledWith('reg')
  })

  it('finds kanban tasks locally and files remotely', async () => {
    const a = api()
    const { result } = renderHook(() => useQuickSearch('invoic', a))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(result.current.find((g) => g.id === 'task')!.items[0].target).toEqual({ type: 'task', board: 'main', id: 't1' })
  })
  it('offers no tasks with the kanban off', async () => {
    const a = api()
    window.nisso = { getAppPrefs: async () => ({ kanban: false }) } as unknown as NissoApi
    const { result } = renderHook(() => useQuickSearch('invoic', a))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(result.current.find((g) => g.id === 'task')).toBeUndefined()
    expect(result.current.find((g) => g.id === 'file')).toBeDefined()
    localStorage.clear()
    delete (window as { nisso?: unknown }).nisso
  })
})
