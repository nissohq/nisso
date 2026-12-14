import { describe, expect, it, vi } from 'vitest'
import { onOpenInfoTab, openInfoTab, takeOpenInfoTab } from './infoTab'

describe('openInfoTab', () => {
  it('reaches every listener with the session key and the tab, until unsubscribed', () => {
    const cb = vi.fn()
    const off = onOpenInfoTab(cb)
    openInfoTab('s1', 'browser')
    expect(cb).toHaveBeenCalledWith({ sessionKey: 's1', tab: 'browser' })
    off()
    openInfoTab('s1', 'screen')
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('a request made before the chat listens is replayed once to the next listener (no fixed delay)', () => {
    openInfoTab('s2', 'browser')
    const cb = vi.fn()
    const off = onOpenInfoTab(cb)
    expect(cb).toHaveBeenCalledWith({ sessionKey: 's2', tab: 'browser' })
    takeOpenInfoTab('s2')
    off()
    const again = vi.fn()
    onOpenInfoTab(again)()
    expect(again).not.toHaveBeenCalled()
  })
})
