import { describe, expect, it } from 'vitest'
import { IPC } from './ipc'
import { LOCAL_ONLY_PUSH, PUSH_CHANNELS, REMOTE_POLICY } from './remote'

const BROWSER_KEYS = [
  'browserState', 'browserChanged', 'browserSetEnabled', 'browserAttach', 'browserFreeze', 'browserNavigate', 'browserNav', 'browserTab',
  'browserHold', 'browserTypeText', 'browserTakeoverAnswer', 'browserClearData'
]
const SCREEN_KEYS = ['screenStatus', 'screenOpenSettings', 'screenGetPlace', 'screenSetPlace', 'screenHold', 'screenHoldState', 'screenHoldChanged']

describe('Browser and Screen on the phone', () => {
  it('every browser and screen channel exists and is denied', () => {
    const keys = Object.keys(IPC).filter((k) => /^(browser|screen)[A-Z]/.test(k)).sort()
    expect(keys).toEqual([...BROWSER_KEYS, ...SCREEN_KEYS].sort())
    for (const k of keys) expect(REMOTE_POLICY[k], k).toBe('denied')
  })
  it('the browser push is window-only', () => {
    expect(Object.values(PUSH_CHANNELS)).not.toContain('browserChanged')
    expect(LOCAL_ONLY_PUSH).toContain('onBrowserChanged')
    expect(Object.values(PUSH_CHANNELS)).not.toContain('screenHoldChanged')
    expect(LOCAL_ONLY_PUSH).toContain('onScreenHoldChanged')
  })
})
