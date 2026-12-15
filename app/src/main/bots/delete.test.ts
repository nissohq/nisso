// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Share } from '../../shared/sharing'
import { setShareLookup } from '../share-lock'
import { AdminError } from '../admin/admin'
import { deleteBot, deletePreview, exportBot } from './delete'
import { fakeDeps } from './fakes.test-util'

const JOBS = [
  { id: 'j1', name: 'Weekly source collection', profile: 'sage', enabled: true, state: 'scheduled' },
  { id: 'j2', name: 'Watching competitor blogs', profile: 'sage', enabled: false, state: 'paused' },
  { id: 'x', name: 'Else', profile: 'vesper', enabled: true, state: 'scheduled' }
]

describe('deletePreview', () => {
  it('collects what goes with the bot', async () => {
    const f = fakeDeps({ jobs: JOBS })
    const p = await deletePreview(f.deps, 'sage', async () => 4)
    expect(p).toEqual({
      id: 'sage',
      displayName: 'sage',
      sessions: 6,
      cronJobs: [{ id: 'j1', name: 'Weekly source collection' }, { id: 'j2', name: 'Watching competitor blogs' }],
      skills: 3,
      channels: [{ platform: 'telegram', label: 'Telegram' }],
      alias: true,
      kanbanTasks: 4
    })
  })

  it('a failing source is null, the rest still arrives', async () => {
    const f = fakeDeps({ jobs: JOBS })
    f.admin.sessionCount.mockRejectedValueOnce(new Error('x'))
    const p = await deletePreview(f.deps, 'sage', async () => {
      throw new Error('board down')
    })
    expect(p.sessions).toBeNull()
    expect(p.kanbanTasks).toBeNull()
    expect(p.cronJobs).toHaveLength(2)
  })
})

// Wired, with no shares, unless a test sets its own.
beforeEach(() => setShareLookup(() => []))

describe('deleteBot', () => {
  it('clears the bot browser only after every check, before the profile goes', async () => {
    const f = fakeDeps()
    const order: string[] = []
    const forget = vi.fn(async (p: string) => void order.push(`forget:${p}`))
    f.admin.deleteProfile.mockImplementation(async () => (order.push('delete'), {} as never))
    await expect(deleteBot(f.deps, 'sage', 'nope', undefined, forget)).rejects.toThrow()
    expect(forget).not.toHaveBeenCalled()
    await deleteBot(f.deps, 'sage', 'sage', undefined, forget)
    expect(order).toEqual(['forget:sage', 'delete'])
  })
  it('a wrong typed name: no DELETE', async () => {
    const f = fakeDeps()
    for (const typed of ['Sage', 'scou', '', 'vesper']) await expect(deleteBot(f.deps, 'sage', typed)).rejects.toThrow(/bots\.typedNameMismatch/)
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
  })

  it('never the default profile, even typed right', async () => {
    const f = fakeDeps()
    await expect(deleteBot(f.deps, 'default', 'default')).rejects.toBeInstanceOf(AdminError)
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
  })

  it('the dev guard refuses before the DELETE', async () => {
    const f = fakeDeps()
    f.guard.mockRejectedValueOnce(new AdminError('http', 'bots.devMockOnly'))
    await expect(deleteBot(f.deps, 'sage', 'sage')).rejects.toThrow(/bots\.devMockOnly/)
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
  })

  it('an unknown bot is refused', async () => {
    const f = fakeDeps()
    await expect(deleteBot(f.deps, 'missing', 'missing')).rejects.toThrow()
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
  })

  it('deletes, cleans the app prefs and passes settlement_pending on', async () => {
    const f = fakeDeps({ hidden: ['sage', 'nim'], paused: { sage: { at: 1, jobs: ['j1'] }, nim: { at: 2, jobs: [] } } })
    f.admin.deleteProfile.mockResolvedValueOnce({ settlementPending: true, retryCommand: 'hermes profile settle sage' })
    const after = vi.fn()
    expect(await deleteBot(f.deps, 'sage', ' sage ', after)).toEqual({ settlementPending: true, retryCommand: 'hermes profile settle sage' })
    expect(f.admin.deleteProfile).toHaveBeenCalledWith('sage')
    expect(f.prefs.get().hiddenBots).toEqual(['nim'])
    expect(f.prefs.get().pausedBots).toEqual({ nim: { at: 2, jobs: [] } })
    expect(after).toHaveBeenCalled()
  })

  it('the main bot is the primary one again when that is deleted', async () => {
    const f = fakeDeps()
    f.prefs.set({ primaryBot: 'sage' })
    await deleteBot(f.deps, 'vesper', 'vesper')
    expect(f.prefs.get().primaryBot).toBe('sage')
    await deleteBot(f.deps, 'sage', 'sage')
    expect(f.prefs.get().primaryBot).toBe('default')
  })
})

describe('exportBot', () => {
  it('asks for a path, then exports; a cancelled dialog exports nothing', async () => {
    const f = fakeDeps()
    expect(await exportBot(f.deps, 'sage', async () => '/d/sage-2026-12-09.tar.gz')).toEqual({ archive: '/d/sage-2026-12-09.tar.gz' })
    expect(await exportBot(f.deps, 'sage', async () => null)).toBeNull()
    expect(f.admin.exportProfile).toHaveBeenCalledTimes(1)
  })
})

describe('deleteBot and shares', () => {
  afterEach(() => setShareLookup(null))
  const share = { id: '0123456789abcdef', guestId: 'g', sourceProfile: 'sage', profile: 'share-0123456789abcdef', revision: 1, state: 'stopped', reason: null, memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5, guestName: 'Anna' } as Share

  it('refuses a bot that has shares, even a stopped one, naming them, and touches nothing', async () => {
    setShareLookup(() => [share])
    const f = fakeDeps()
    const forget = vi.fn(async () => undefined)
    await expect(deleteBot(f.deps, 'sage', 'sage', undefined, forget)).rejects.toThrow(/sharing\.botShared.*Anna/)
    expect(forget).not.toHaveBeenCalled()
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
    await deleteBot(f.deps, 'vesper', 'vesper')
    expect(f.admin.deleteProfile).toHaveBeenCalledWith('vesper')
  })

  it('a broken share list refuses with that reason', async () => {
    setShareLookup(() => {
      throw new LocalizedError('sharing.storeBroken')
    })
    const f = fakeDeps()
    await expect(deleteBot(f.deps, 'sage', 'sage')).rejects.toThrow(/sharing\.storeBroken/)
    expect(f.admin.deleteProfile).not.toHaveBeenCalled()
  })
})
