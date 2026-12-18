// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import { configureAppInstance, devSlot, DEV_USER_DATA_DIR } from './app-instance'
import { setStagingDir, STAGING_DIR, stagingDir } from './chat/staging'
import { IDENTITY } from '../shared/identity'
import { APP_NAMES } from '../shared/coexist'

function fakeApp(isPackaged: boolean, lock = true) {
  const a = new EventEmitter() as EventEmitter & Record<string, unknown>
  const order: string[] = []
  Object.assign(a, {
    isPackaged,
    getPath: vi.fn((n: string) => (n === 'appData' ? '/AS' : `/AS/${n}`)),
    setPath: vi.fn(() => order.push('setPath')),
    requestSingleInstanceLock: vi.fn(() => (order.push('lock'), lock)),
    quit: vi.fn()
  })
  return { app: a as never as Parameters<typeof configureAppInstance>[0] & { setPath: ReturnType<typeof vi.fn>; quit: ReturnType<typeof vi.fn> } & EventEmitter, order }
}

describe('configureAppInstance', () => {
  it('dev: separate userData dir, set before the single-instance lock', () => {
    const { app, order } = fakeApp(false)
    expect(configureAppInstance(app, vi.fn())).toBe(true)
    expect(DEV_USER_DATA_DIR).toBe(`${APP_NAMES.devUserData}`)
    expect(app.setPath).toHaveBeenCalledWith('userData', join('/AS', `${APP_NAMES.devUserData}`))
    expect(order).toEqual(['setPath', 'lock'])
  })

  it('packaged build sets userData to appData/IDENTITY.name', () => {
    const { app, order } = fakeApp(true)
    configureAppInstance(app, vi.fn())
    expect(app.setPath).toHaveBeenCalledWith('userData', join('/AS', IDENTITY.name))
    expect(app.setPath).toHaveBeenCalledWith('userData', join('/AS', APP_NAMES.commentAuthor))
    expect(order).toEqual(['setPath', 'lock'])
  })

  it('a development run keeps its attached files apart from those of the installed app', () => {
    setStagingDir(STAGING_DIR)
    configureAppInstance(fakeApp(true).app, vi.fn())
    expect(stagingDir()).toBe(STAGING_DIR)
    configureAppInstance(fakeApp(false).app, vi.fn())
    const dev = stagingDir()
    vi.stubEnv(`${APP_NAMES.envPrefix}DEV_SLOT`, '3')
    configureAppInstance(fakeApp(false).app, vi.fn())
    vi.unstubAllEnvs()
    expect(new Set([STAGING_DIR, dev, stagingDir()]).size).toBe(3)
    expect(dirname(dev)).toBe(dirname(STAGING_DIR))
    setStagingDir(STAGING_DIR)
  })

  it('second instance: quits when the lock is taken', () => {
    const { app } = fakeApp(true, false)
    expect(configureAppInstance(app, vi.fn())).toBe(false)
    expect(app.quit).toHaveBeenCalled()
  })

  it('primary instance: second-instance shows the window', () => {
    const { app } = fakeApp(true)
    const show = vi.fn()
    configureAppInstance(app, show)
    app.emit('second-instance')
    expect(show).toHaveBeenCalledTimes(1)
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('second-instance passes the command line on (nisso:// launches)', () => {
    const { app } = fakeApp(true)
    const cb = vi.fn()
    configureAppInstance(app, cb)
    app.emit('second-instance', {}, ['/App', 'nisso://apps/demo'])
    expect(cb).toHaveBeenCalledWith(['/App', 'nisso://apps/demo'])
  })
})

it('devSlot: a small positive integer from NISSO_DEV_SLOT, otherwise 0', () => {
  expect(devSlot({ [`${APP_NAMES.envPrefix}DEV_SLOT`]: '3' })).toBe(3)
  expect(devSlot({})).toBe(0)
  expect(devSlot({ [`${APP_NAMES.envPrefix}DEV_SLOT`]: 'x' })).toBe(0)
  expect(devSlot({ [`${APP_NAMES.envPrefix}DEV_SLOT`]: '99' })).toBe(0)
})
