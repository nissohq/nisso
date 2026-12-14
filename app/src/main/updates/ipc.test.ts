// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { updateHandlers } from './ipc'
import { IPC } from '../../shared/ipc'
import { REMOTE_POLICY } from '../../shared/remote'
import { IDLE_UPDATE_STATE } from '../../shared/updates'
import type { UpdateController } from './controller'

describe('update IPC', () => {
  it('every call goes to the controller; without one the fallback state, not-ready, and the switch is still stored', async () => {
    const ready = { ...IDLE_UPDATE_STATE, phase: 'ready', version: '1.4.0' }
    const c = {
      state: vi.fn(() => ready),
      restart: vi.fn(() => 'confirm'),
      check: vi.fn(() => ({ ...ready, phase: 'checking' })),
      download: vi.fn(() => ({ ...ready, phase: 'downloading' })),
      setAutoDownload: vi.fn((on: boolean) => ({ ...ready, autoDownload: on }))
    }
    let current: UpdateController | null = null
    const quiet = { ...IDLE_UPDATE_STATE, current: '0.1.0', autoDownload: false }
    const save = vi.fn()
    const h = updateHandlers(() => current, () => quiet, save)
    expect(await h[IPC.updateState]()).toEqual(quiet)
    expect(await h[IPC.updateRestart]()).toBe('not-ready')
    expect(await h[IPC.updateCheck]()).toEqual(quiet)
    expect(await h[IPC.updateDownload]()).toEqual(quiet)
    expect(await h[IPC.updateSetAutoDownload](true as never)).toEqual(quiet)
    expect(save).toHaveBeenCalledWith(true)
    await h[IPC.updateSetAutoDownload]('yes' as never)
    expect(save).toHaveBeenCalledTimes(1)

    current = c as never
    expect(await h[IPC.updateState]()).toMatchObject({ phase: 'ready' })
    expect(await h[IPC.updateRestart](true as never)).toBe('confirm')
    expect(c.restart).toHaveBeenLastCalledWith({ force: true })
    await h[IPC.updateRestart]('yes' as never)
    expect(c.restart).toHaveBeenLastCalledWith({ force: false })
    expect(await h[IPC.updateCheck]()).toMatchObject({ phase: 'checking' })
    expect(await h[IPC.updateDownload]()).toMatchObject({ phase: 'downloading' })
    expect(await h[IPC.updateSetAutoDownload](false as never)).toMatchObject({ autoDownload: false })
    expect(c.setAutoDownload).toHaveBeenCalledWith(false)
    await h[IPC.updateSetAutoDownload](1 as never)
    expect(c.setAutoDownload).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('all update calls are denied for the phone; the push is window-only', () => {
    for (const k of ['updateState', 'updateRestart', 'updateCheck', 'updateDownload', 'updateSetAutoDownload']) expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(REMOTE_POLICY.updateStateChanged).toBeUndefined()
  })
})
