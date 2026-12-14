// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { MemoryBackend } from '../../shared/engine'
import { decodeError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { memHandlers } from '../../core/remote-handlers'
import type { HindsightClient } from '../hindsight/client'
import { memoryViewSource, viewInfo } from './view'

const prefs = (memory: MemoryBackend) => ({ get: () => ({ engine: { memory } }) })
const engine = (mode: 'builtin' | 'external') => ({ mode, profileDir: (p: string) => `/h/${p}` })
const fakeHs = () =>
  ({
    banks: vi.fn(async () => ({ banks: [], defaultBank: 'u-default' })),
    stats: vi.fn(async () => ({ memories: 1, links: 0, documents: 0, byType: { world: 1, experience: 0, observation: 0 }, lastWriteAt: null, pending: 0 })),
    timeseries: vi.fn(async () => []),
    entityGraph: vi.fn(async () => ({ nodes: [], edges: [], totalEntities: 0 })),
    entity: vi.fn(),
    memories: vi.fn(async () => ({ items: [], total: 0 }))
  }) as unknown as HindsightClient & Record<string, ReturnType<typeof vi.fn>>

describe('memoryViewSource (router)', () => {
  it('external engine always routes to the Hindsight client, whatever the backend pref (invariant)', async () => {
    for (const m of ['nisso', 'hindsight', 'none'] as const) {
      const hs = fakeHs()
      const src = memoryViewSource(engine('external'), prefs(m), { hs })
      expect(src?.kind).toBe('hindsight')
      await src!.stats('u-default')
      await src!.graph('u-default', 300, 1)
      expect(hs.stats).toHaveBeenCalledWith('u-default')
      expect(hs.entityGraph).toHaveBeenCalledWith('u-default', 300, 1)
    }
  })

  it('built-in: nisso → Nisso view with tiers and a daily log; hindsight → Hindsight; none → null', () => {
    expect(viewInfo(memoryViewSource(engine('builtin'), prefs('nisso')))).toEqual({ kind: 'nisso', types: ['hot', 'warm', 'cold', 'shared'], dailyLog: true })
    expect(viewInfo(memoryViewSource(engine('builtin'), prefs('hindsight'), { hs: fakeHs() }))).toEqual({ kind: 'hindsight', types: ['world', 'experience', 'observation'], dailyLog: false })
    expect(memoryViewSource(engine('builtin'), prefs('none'))).toBeNull()
    expect(viewInfo(null)).toEqual({ kind: null, types: [], dailyLog: false })
  })

  it('mem* handlers: none answers memInfo and refuses the reads; arguments are sanitised', async () => {
    const off = memHandlers(() => null)
    expect(await off[IPC.memInfo]()).toEqual({ kind: null, types: [], dailyLog: false })
    try {
      await off[IPC.memStats]('default')
      throw new Error('no error')
    } catch (e) {
      expect(decodeError(e)?.code).toBe('hindsight.memoryOff')
    }
    const hs = fakeHs()
    const h = memHandlers(() => memoryViewSource(engine('external'), prefs('nisso'), { hs }))
    await h[IPC.memItems]('b', { q: 'x', limit: 5, evil: 1, type: 3 })
    expect(hs.memories).toHaveBeenCalledWith('b', { type: undefined, q: 'x', entityId: undefined, limit: 5, offset: undefined })
    await h[IPC.memBanks](undefined)
    expect(hs.banks).toHaveBeenCalledWith('default')
  })
})
