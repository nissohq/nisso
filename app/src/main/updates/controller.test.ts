// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_EVERY_MS, FIRST_CHECK_MS, createUpdateController, type UpdaterPort } from './controller'
import { IDLE_UPDATE_STATE, type UpdateState } from '../../shared/updates'

type Ev = Parameters<UpdaterPort['on']>[0]

/** A fake updater port: records checks and lets the test emit its events. */
function fakePort() {
  const handlers = new Map<Ev, ((arg?: unknown) => void)[]>()
  const port = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowDowngrade: true,
    allowPrerelease: true,
    checkForUpdates: vi.fn(async () => null as unknown),
    downloadUpdate: vi.fn(async () => null as unknown),
    quitAndInstall: vi.fn((beforeQuit?: () => void): void | Promise<'installing' | 'manual'> => void beforeQuit?.()),
    on: vi.fn((ev: Ev, cb: (arg?: unknown) => void) => void handlers.set(ev, [...(handlers.get(ev) ?? []), cb]))
  }
  const emit = (ev: Ev, arg?: unknown) => (handlers.get(ev) ?? []).forEach((cb) => cb(arg))
  return { port, emit }
}

const NOW = 1_700_000_000_000
const IDLE: UpdateState = { ...IDLE_UPDATE_STATE, current: '1.3.0', enabled: true }

function mk(over: { packaged?: boolean; busy?: boolean; auto?: boolean } = {}) {
  const { port, emit } = fakePort()
  const states: UpdateState[] = []
  const order: string[] = []
  port.quitAndInstall.mockImplementation((beforeQuit) => {
    beforeQuit?.()
    order.push('quitAndInstall')
  })
  const beforeInstall = vi.fn(() => void order.push('beforeInstall'))
  const relaunch = vi.fn(() => void order.push('relaunch'))
  const saveAutoDownload = vi.fn()
  let busy = over.busy ?? false
  const c = createUpdateController({
    port,
    packaged: over.packaged ?? true,
    current: '1.3.0',
    busy: () => busy,
    notesUrl: (v) => `https://github.com/o/r/releases/tag/v${v}`,
    onState: (s) => states.push(s),
    autoDownload: () => over.auto ?? true,
    saveAutoDownload,
    now: () => NOW,
    beforeInstall,
    relaunch
  })
  return { c, port, emit, states, order, beforeInstall, saveAutoDownload, setBusy: (b: boolean) => (busy = b) }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('update controller', () => {
  it('dev build never checks', () => {
    const { c, port } = mk({ packaged: false })
    c.start()
    vi.advanceTimersByTime(CHECK_EVERY_MS * 3)
    expect(port.checkForUpdates).not.toHaveBeenCalled()
    expect(port.on).not.toHaveBeenCalled()
    expect(port.autoDownload).toBe(false)
    expect(c.state()).toEqual({ ...IDLE, enabled: false })
    // A manual check does nothing either.
    expect(c.check().phase).toBe('idle')
    expect(port.checkForUpdates).not.toHaveBeenCalled()
  })

  it('checks after 30 s and every 6 h', () => {
    const { c, port } = mk()
    expect(FIRST_CHECK_MS).toBe(30_000)
    expect(CHECK_EVERY_MS).toBe(6 * 60 * 60_000)
    c.start()
    vi.advanceTimersByTime(FIRST_CHECK_MS - 1)
    expect(port.checkForUpdates).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(port.checkForUpdates).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(CHECK_EVERY_MS)
    expect(port.checkForUpdates).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(CHECK_EVERY_MS)
    expect(port.checkForUpdates).toHaveBeenCalledTimes(3)
  })

  it('start twice does not double the checks', () => {
    const { c, port } = mk()
    c.start()
    c.start()
    vi.advanceTimersByTime(FIRST_CHECK_MS + CHECK_EVERY_MS)
    expect(port.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('sets the safe updater flags', () => {
    const { c, port } = mk()
    c.start()
    // Ruling I6: an update installs only on the explicit restart click, never on a plain quit.
    expect(port).toMatchObject({ autoDownload: true, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false })
  })

  it('ready carries version and notes url', () => {
    const { c, emit, states } = mk()
    c.start()
    emit('checking-for-update')
    expect(c.state().phase).toBe('checking')
    emit('update-available', { version: '1.4.0' })
    expect(c.state()).toMatchObject({ phase: 'downloading', version: '1.4.0' })
    emit('download-progress', { percent: 40 })
    expect(c.state().percent).toBe(40)
    emit('update-downloaded', { version: '1.4.0', notes: { hu: ['New'], en: ['New'] } })
    expect(c.state()).toEqual({ ...IDLE, phase: 'ready', version: '1.4.0', notesUrl: 'https://github.com/o/r/releases/tag/v1.4.0', checkedAt: NOW, notes: { hu: ['New'], en: ['New'] } })
    expect(states.at(-1)).toEqual(c.state())
  })

  it('shows the app, then the engine, being downloaded; ready says when the engine is still to come', () => {
    const { c, emit } = mk()
    c.start()
    emit('update-available', { version: '1.4.0' })
    emit('download-progress', { percent: 100 })
    expect(c.state()).toMatchObject({ phase: 'downloading', percent: 100, part: 'app' })
    emit('download-progress', { percent: 3, part: 'engine' })
    expect(c.state()).toMatchObject({ phase: 'downloading', percent: 3, part: 'engine' })
    emit('update-downloaded', { version: '1.4.0', engineLater: true })
    expect(c.state()).toMatchObject({ phase: 'ready', engineLater: true })
  })

  it('a new engine that waits for the next launch: restart starts the same app again, asking first while busy', () => {
    const { c, order, setBusy } = mk({ busy: true })
    expect(c.restart()).toBe('not-ready')
    c.engineReady()
    expect(c.state()).toMatchObject({ phase: 'idle', engineReady: true })
    expect(c.restart()).toBe('confirm')
    setBusy(false)
    expect(c.restart()).toBe('restarting')
    expect(c.restart()).toBe('restarting')
    expect(order).toEqual(['relaunch'])
  })

  it('a newer app that is ready goes before the waiting engine', () => {
    const { c, emit, order } = mk()
    c.start()
    c.engineReady()
    emit('update-downloaded', { version: '1.4.0' })
    expect(c.restart()).toBe('restarting')
    expect(order).toEqual(['beforeInstall', 'quitAndInstall'])
  })

  it('no update goes back to idle', () => {
    const { c, emit } = mk()
    c.start()
    emit('checking-for-update')
    emit('update-not-available', { version: '1.3.0' })
    expect(c.state()).toEqual({ ...IDLE, checkedAt: NOW })
  })

  it('restart asks while busy', async () => {
    const { c, port, emit, setBusy } = mk({ busy: true })
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    expect(c.restart()).toBe('confirm')
    expect(port.quitAndInstall).not.toHaveBeenCalled()
    expect(c.restart({ force: true })).toBe('restarting')
    expect(port.quitAndInstall).toHaveBeenCalledTimes(1)
    setBusy(false)
    await Promise.resolve()
    expect(c.restart()).toBe('restarting')
  })

  it('restart marks the app as quitting before quitAndInstall (the window close handler must not swallow it)', () => {
    const { c, emit, order, beforeInstall } = mk()
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    expect(c.restart()).toBe('restarting')
    expect(order).toEqual(['beforeInstall', 'quitAndInstall'])
    expect(beforeInstall).toHaveBeenCalledTimes(1)
  })

  it('restart before ready is not-ready', () => {
    const { c, port, emit } = mk()
    expect(c.restart()).toBe('not-ready')
    c.start()
    emit('update-available', { version: '1.4.0' })
    expect(c.restart({ force: true })).toBe('not-ready')
    expect(port.quitAndInstall).not.toHaveBeenCalled()
  })

  it('offline error stays quiet', async () => {
    const { c, port, emit } = mk()
    port.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'))
    c.start()
    vi.advanceTimersByTime(FIRST_CHECK_MS)
    await vi.waitFor(() => expect(c.state().phase).toBe('error'))
    expect(c.state().error).toContain('updates.checkFailed')
    expect(c.state().error).not.toContain('ERR_INTERNET')
    expect(c.state().version).toBeNull()
    emit('error', new Error('offline again'))
    expect(c.state().phase).toBe('error')
    vi.advanceTimersByTime(CHECK_EVERY_MS)
    expect(port.checkForUpdates).toHaveBeenCalledTimes(2)
    emit('update-downloaded', { version: '1.4.0' })
    expect(c.state()).toMatchObject({ phase: 'ready', version: '1.4.0', error: null })
  })

  it('a ready update is not checked again and survives a late error', () => {
    const { c, port, emit } = mk()
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    vi.advanceTimersByTime(FIRST_CHECK_MS + CHECK_EVERY_MS)
    expect(port.checkForUpdates).not.toHaveBeenCalled()
    emit('error', new Error('x'))
    expect(c.state().phase).toBe('ready')
  })

  it('stop clears the timers', () => {
    const { c, port } = mk()
    c.start()
    c.stop()
    vi.advanceTimersByTime(FIRST_CHECK_MS + CHECK_EVERY_MS * 2)
    expect(port.checkForUpdates).not.toHaveBeenCalled()
    const b = mk()
    b.c.start()
    vi.advanceTimersByTime(FIRST_CHECK_MS)
    b.c.stop()
    vi.advanceTimersByTime(CHECK_EVERY_MS * 2)
    expect(b.port.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('automatic download off: a found version is available, "Download" downloads it', () => {
    const { c, port, emit } = mk({ auto: false })
    c.start()
    expect(port.autoDownload).toBe(false)
    expect(c.state().autoDownload).toBe(false)
    emit('update-available', { version: '1.4.0', notes: { hu: ['a'], en: [] } })
    expect(c.state()).toMatchObject({ phase: 'available', version: '1.4.0', percent: null, checkedAt: NOW, notes: { hu: ['a'], en: [] } })
    expect(c.download()).toMatchObject({ phase: 'downloading', percent: 0 })
    expect(port.downloadUpdate).toHaveBeenCalledTimes(1)
    // Not again while it runs.
    c.download()
    expect(port.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('a failed download is quiet and the next check retries', async () => {
    const { c, port, emit } = mk({ auto: false })
    port.downloadUpdate.mockRejectedValueOnce(new Error('sha256 mismatch'))
    c.start()
    emit('update-available', { version: '1.4.0' })
    c.download()
    await vi.waitFor(() => expect(c.state().phase).toBe('error'))
    expect(c.state().error).toContain('updates.checkFailed')
  })

  it('the switch is stored, sets the port, and turning it on downloads an available update', () => {
    const { c, port, emit, saveAutoDownload } = mk({ auto: false })
    c.start()
    emit('update-available', { version: '1.4.0' })
    expect(c.setAutoDownload(false).autoDownload).toBe(false)
    expect(saveAutoDownload).not.toHaveBeenCalled()
    const s = c.setAutoDownload(true)
    expect(saveAutoDownload).toHaveBeenCalledWith(true)
    expect(port.autoDownload).toBe(true)
    expect(s).toMatchObject({ autoDownload: true, phase: 'downloading' })
    expect(port.downloadUpdate).toHaveBeenCalledTimes(1)
    c.setAutoDownload(false)
    expect(saveAutoDownload).toHaveBeenLastCalledWith(false)
    expect(port.autoDownload).toBe(false)
  })

  it('a manual check runs at once while idle, error or available; not while checking, downloading or ready', () => {
    const { c, port, emit } = mk({ auto: false })
    c.start()
    c.check()
    expect(port.checkForUpdates).toHaveBeenCalledTimes(1)
    emit('checking-for-update')
    c.check()
    expect(port.checkForUpdates).toHaveBeenCalledTimes(1)
    emit('update-available', { version: '1.4.0' })
    c.check()
    expect(port.checkForUpdates).toHaveBeenCalledTimes(2)
    emit('error', new Error('x'))
    c.check()
    expect(port.checkForUpdates).toHaveBeenCalledTimes(3)
    emit('download-progress', { percent: 5 })
    c.check()
    emit('update-downloaded', { version: '1.4.0' })
    c.check()
    expect(port.checkForUpdates).toHaveBeenCalledTimes(3)
  })

  it('a check that ends without an event goes back to idle with the time', async () => {
    const { c, port, emit } = mk()
    port.checkForUpdates.mockImplementationOnce(async () => void emit('checking-for-update'))
    c.start()
    vi.advanceTimersByTime(FIRST_CHECK_MS)
    await vi.waitFor(() => expect(c.state()).toMatchObject({ phase: 'idle', checkedAt: NOW }))
  })

  it('a manual install (folder not writable) is shown in the state; the app does not quit', async () => {
    const { c, port, emit, beforeInstall } = mk()
    port.quitAndInstall.mockImplementation(async () => 'manual' as const)
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    expect(c.restart()).toBe('restarting')
    await vi.waitFor(() => expect(c.state().manual).toBe(true))
    expect(c.state().installing).toBe(false)
    expect(beforeInstall).not.toHaveBeenCalled()
    expect(c.state().phase).toBe('ready')
  })

  it('a failed install keeps the update ready with an error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { c, port, emit } = mk()
    port.quitAndInstall.mockImplementation(async () => {
      throw new Error('hdiutil failed')
    })
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    c.restart()
    expect(c.state().installing).toBe(true) // shown at once, before anything was copied
    await vi.waitFor(() => expect(c.state().error).toContain('updates.installFailed'))
    expect(c.state().installing).toBe(false)
    expect(c.state().phase).toBe('ready')
    // A second click tries again.
    c.restart()
    expect(port.quitAndInstall).toHaveBeenCalledTimes(2)
    err.mockRestore()
  })

  it('once the install is handed over, a click while the app quits does not start a second one', async () => {
    const { c, port, emit } = mk()
    port.quitAndInstall.mockImplementation(async () => 'installing' as const)
    c.start()
    emit('update-downloaded', { version: '1.4.0' })
    c.restart()
    // The port has handed over; the app is still shutting down (its before-quit handlers take a moment).
    await vi.advanceTimersByTimeAsync(0)
    expect(c.state().installing).toBe(true)
    expect(c.restart()).toBe('restarting')
    expect(port.quitAndInstall).toHaveBeenCalledTimes(1)
  })
})
