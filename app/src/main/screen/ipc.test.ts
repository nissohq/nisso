import { describe, expect, it, vi } from 'vitest'
import { IPC } from '../../shared/ipc'
import { screenHandlers } from './ipc'
import { ScreenHold } from './hold'

const mk = (over: Record<string, unknown> = {}) => {
  const deps = {
    status: { get: vi.fn(async () => ({ accessibility: true, screenRecording: true, checkedAt: 1 })) },
    place: { get: vi.fn(async () => 'local' as const), set: vi.fn(async (_p: string, pl: string) => pl) },
    hold: new ScreenHold(),
    openSettings: vi.fn(async () => {}),
    ...over
  }
  return { deps, h: screenHandlers(deps as never) as Record<string, (...a: unknown[]) => Promise<unknown>> }
}

describe('screen IPC', () => {
  it('registers exactly the six screen channels', () => {
    expect(Object.keys(mk().h).sort()).toEqual([IPC.screenGetPlace, IPC.screenHold, IPC.screenHoldState, IPC.screenOpenSettings, IPC.screenSetPlace, IPC.screenStatus].sort())
  })
  it('opens only the three System Settings privacy panes', async () => {
    const { deps, h } = mk()
    await h[IPC.screenOpenSettings]('screen')
    await h[IPC.screenOpenSettings]('accessibility')
    await h[IPC.screenOpenSettings]('microphone')
    expect(deps.openSettings.mock.calls).toEqual([
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']
    ])
    await expect(h[IPC.screenOpenSettings]('file:///etc/passwd')).rejects.toThrow()
    expect(deps.openSettings).toHaveBeenCalledTimes(3)
  })
  it('reads and writes the place for the named profile only', async () => {
    const { deps, h } = mk()
    expect(await h[IPC.screenGetPlace]('sage')).toBe('local')
    expect(await h[IPC.screenSetPlace]('sage', 'auto')).toBe('auto')
    expect(deps.place.set).toHaveBeenCalledWith('sage', 'auto')
    await expect(h[IPC.screenGetPlace]('')).rejects.toThrow()
    await expect(h[IPC.screenSetPlace]('', 'auto')).rejects.toThrow()
  })
  it('holds and lets go per profile', async () => {
    const { deps, h } = mk()
    await h[IPC.screenHold]('sage', true)
    expect(deps.hold.isHeld('sage')).toBe(true)
    await h[IPC.screenHold]('sage', false)
    expect(deps.hold.isHeld('sage')).toBe(false)
    await expect(h[IPC.screenHold]('', true)).rejects.toThrow()
  })
  it('screenStatus asks for the default profile (the driver is machine-wide)', async () => {
    const { deps, h } = mk()
    await h[IPC.screenStatus]()
    expect(deps.status.get).toHaveBeenCalledWith(undefined)
  })
})
