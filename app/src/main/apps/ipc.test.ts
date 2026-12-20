// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { IPC } from '../../shared/ipc'
import { REMOTE_POLICY } from '../../shared/remote'
import { appsHandlers } from './ipc'

it('appsOpen opens the app (slug string, positive integer version only) and is denied for the phone', () => {
  const apps = { open: vi.fn() }
  const h = appsHandlers(apps as never)
  h[IPC.appsOpen]('report' as never, 2 as never)
  h[IPC.appsOpen](5 as never, 1.5 as never)
  expect(apps.open).toHaveBeenNthCalledWith(1, 'report', 2)
  expect(apps.open).toHaveBeenNthCalledWith(2, '', undefined)
  expect(REMOTE_POLICY.appsOpen).toBe('denied')
})

it('no service: no handlers', () => {
  expect(appsHandlers(undefined)).toEqual({})
})

it('desktop install / uninstall / reveal go to the service with the slug, all denied for the phone', async () => {
  const apps = { installDesktop: vi.fn(async () => {}), uninstallDesktop: vi.fn(async () => {}), revealDesktop: vi.fn() }
  const h = appsHandlers(apps as never)
  await h[IPC.appsInstall]('report' as never)
  await h[IPC.appsUninstall]('report' as never)
  h[IPC.appsReveal]('report' as never)
  expect(apps.installDesktop).toHaveBeenCalledWith('report')
  expect(apps.uninstallDesktop).toHaveBeenCalledWith('report')
  expect(apps.revealDesktop).toHaveBeenCalledWith('report')
  for (const k of ['appsInstall', 'appsUninstall', 'appsReveal']) expect(REMOTE_POLICY[k]).toBe('denied')
})

it('list, rename, remove and version switch reach the service; a bad version is refused; all but the list denied for the phone', async () => {
  const apps = { views: vi.fn(async () => [{ slug: 'a' }]), removeApp: vi.fn(async () => {}), store: { rename: vi.fn(), setCurrent: vi.fn() } }
  const h = appsHandlers(apps as never)
  expect(await h[IPC.appsList]()).toEqual([{ slug: 'a' }])
  h[IPC.appsRename]('a' as never, 'New' as never)
  expect(apps.store.rename).toHaveBeenCalledWith('a', 'New')
  await h[IPC.appsRemove]('a' as never)
  expect(apps.removeApp).toHaveBeenCalledWith('a')
  h[IPC.appsSetVersion]('a' as never, 2 as never)
  expect(apps.store.setCurrent).toHaveBeenCalledWith('a', 2)
  expect(() => h[IPC.appsSetVersion]('a' as never, 'x' as never)).toThrow(/apps\.noVersion/)
  // The list is the phone's too, without addresses (shared/remote.test.ts).
  for (const k of ['appsRename', 'appsRemove', 'appsSetVersion']) expect(REMOTE_POLICY[k]).toBe('denied')
})

it('server status / retry go to the service and are denied for the phone', async () => {
  const apps = { serverStatus: vi.fn(() => ({ error: 'x' })), retryServer: vi.fn(async () => {}) }
  const h = appsHandlers(apps as never)
  expect(h[IPC.appsServerStatus]()).toEqual({ error: 'x' })
  await h[IPC.appsServerRetry]()
  expect(apps.retryServer).toHaveBeenCalled()
  for (const k of ['appsServerStatus', 'appsServerRetry']) expect(REMOTE_POLICY[k]).toBe('denied')
})

it('legacy launcher count and rewrite go to the service and are denied for the phone', async () => {
  const apps = { legacyLaunchers: vi.fn(() => 2), relaunchers: vi.fn(async () => ({ rewritten: 2 })) }
  const h = appsHandlers(apps as never)
  expect(await h[IPC.appsLegacyLaunchers]()).toBe(2)
  expect(await h[IPC.appsRelaunchers]()).toEqual({ rewritten: 2 })
  for (const k of ['appsLegacyLaunchers', 'appsRelaunchers']) expect(REMOTE_POLICY[k]).toBe('denied')
})
