// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

type Handler = (e: any) => void

function load(opts: { badgeApi?: boolean; windows?: any[] } = {}) {
  const handlers: Record<string, Handler> = {}
  const navigator: any = opts.badgeApi === false ? {} : { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) }
  const self: any = {
    addEventListener: (t: string, h: Handler) => (handlers[t] = h),
    registration: { showNotification: vi.fn(async () => {}) },
    navigator,
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn(async () => opts.windows ?? []),
      openWindow: vi.fn(async () => {})
    }
  }
  runInNewContext(readFileSync('src/renderer/mobile/sw.js', 'utf8'), { self })
  return { self, handlers, navigator }
}

async function push(env: ReturnType<typeof load>, json: () => unknown) {
  const waits: Promise<unknown>[] = []
  env.handlers.push({ data: { json }, waitUntil: (p: Promise<unknown>) => waits.push(p) })
  await Promise.all(waits)
  expect(waits.length).toBe(1)
}

async function click(env: ReturnType<typeof load>, data: unknown) {
  const waits: Promise<unknown>[] = []
  const notification = { close: vi.fn(), data }
  env.handlers.notificationclick({ notification, waitUntil: (p: Promise<unknown>) => waits.push(p) })
  await Promise.all(waits)
  return notification
}

describe('service worker push', () => {
  it("push shows the notification with the payload's url and tag", async () => {
    const env = load()
    await push(env, () => ({ title: 'T', body: 'B', url: '/#/inbox/k1', tag: 'k1', badge: 2 }))
    expect(env.self.registration.showNotification).toHaveBeenCalledWith('T', {
      body: 'B',
      tag: 'k1',
      data: { url: '/#/inbox/k1' },
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png'
    })
  })

  it('push sets the badge, and clears it at 0', async () => {
    const env = load()
    await push(env, () => ({ title: 'T', body: 'B', url: '/#/inbox', tag: 'x', badge: 3 }))
    expect(env.navigator.setAppBadge).toHaveBeenCalledWith(3)
    await push(env, () => ({ title: 'T', body: 'B', url: '/#/inbox', tag: 'x', badge: 0 }))
    expect(env.navigator.clearAppBadge).toHaveBeenCalledTimes(1)
  })

  it('a malformed payload still shows a notification', async () => {
    const env = load()
    await push(env, () => {
      throw new Error('bad json')
    })
    expect(env.self.registration.showNotification).toHaveBeenCalledWith(
      'Nisso',
      expect.objectContaining({ body: 'Something new is waiting for you.', data: { url: '/#/inbox' } })
    )
    expect(env.navigator.setAppBadge).not.toHaveBeenCalled()
  })

  it('no setAppBadge support does not break the notification', async () => {
    const env = load({ badgeApi: false })
    await push(env, () => ({ title: 'T', body: 'B', url: '/#/inbox', tag: 'x', badge: 2 }))
    expect(env.self.registration.showNotification).toHaveBeenCalledTimes(1)
  })

  it('a rejecting setAppBadge does not break the notification', async () => {
    const env = load()
    env.navigator.setAppBadge = vi.fn(async () => {
      throw new Error('nope')
    })
    await push(env, () => ({ title: 'T', body: 'B', url: '/#/inbox', tag: 'x', badge: 2 }))
    expect(env.self.registration.showNotification).toHaveBeenCalledTimes(1)
  })
})

describe('service worker notification click', () => {
  it('click with an open window posts nisso:open and focuses it; openWindow not called', async () => {
    const win = { postMessage: vi.fn(), focus: vi.fn(async () => {}) }
    const env = load({ windows: [win] })
    const n = await click(env, { url: '/#/inbox/k1' })
    expect(n.close).toHaveBeenCalled()
    expect(win.postMessage).toHaveBeenCalledWith({ type: 'nisso:open', url: '/#/inbox/k1' })
    expect(win.focus).toHaveBeenCalled()
    expect(env.self.clients.openWindow).not.toHaveBeenCalled()
    expect(env.self.clients.matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true })
  })

  it('click with no window opens the url', async () => {
    const env = load()
    await click(env, { url: '/#/chat/a/b' })
    expect(env.self.clients.openWindow).toHaveBeenCalledWith('/#/chat/a/b')
  })

  it('a foreign url falls back to /#/inbox', async () => {
    const env = load()
    await click(env, { url: 'https://evil.example/' })
    expect(env.self.clients.openWindow).toHaveBeenCalledWith('/#/inbox')
  })
})
