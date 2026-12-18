// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import type { Prefs } from './prefs'
import { setCurrentPrefs } from './prefs'

const shown = vi.hoisted(() => [] as { title: string; body: string; click?: () => void }[])
vi.mock('electron', () => ({
  app: {}, Menu: {}, Tray: class {}, nativeImage: {},
  Notification: class {
    static isSupported = () => true
    private readonly one: (typeof shown)[number]
    constructor(o: { title: string; body: string }) {
      this.one = { title: o.title, body: o.body }
    }
    on(event: string, cb: () => void): void {
      if (event === 'click') this.one.click = cb
    }
    show(): void {
      shown.push(this.one)
    }
  }
}))
const { showPhonePaired } = await import('./background')

const prefs = (notificationsEnabled: boolean) => ({ languageResolved: () => 'en', get: () => ({ notificationsEnabled }) }) as unknown as Prefs
beforeEach(() => {
  shown.length = 0
  setCurrentPrefs(prefs(true))
})

it('the owner hears that a phone was paired, and what to do if it was not them', () => {
  const showWindow = vi.fn()
  showPhonePaired(prefs(true), { showWindow }, 'iPhone')
  expect(shown).toMatchObject([{ title: 'New phone paired: iPhone', body: 'If it was not you, revoke it under Settings › Phone.' }])
  shown[0].click!()
  expect(showWindow).toHaveBeenCalledOnce()
})

it('not where notifications are turned off', () => {
  showPhonePaired(prefs(false), { showWindow: vi.fn() }, 'iPhone')
  expect(shown).toEqual([])
})
