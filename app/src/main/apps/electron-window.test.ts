// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ BrowserWindow: class {}, session: { fromPartition: () => ({}) } }))

import { isPublishedAppWindow, lockCaptureWindow } from './electron-window'

describe('lockCaptureWindow', () => {
  it('denies new windows and webviews and blocks navigation off the app', () => {
    const on: Record<string, (e: { preventDefault(): void }, u?: string) => void> = {}
    let open: () => { action: 'deny' } = () => ({ action: 'deny' })
    lockCaptureWindow(
      { webContents: { setWindowOpenHandler: (cb) => { open = cb }, on: (ev, cb) => { on[ev] = cb } } },
      'http://127.0.0.1:9782/apps/demo/v1/'
    )
    expect(open()).toEqual({ action: 'deny' })
    const bad = { preventDefault: vi.fn() }
    on['will-navigate'](bad, 'https://evil.example/')
    on['will-redirect'](bad, 'http://127.0.0.1:9782/apps/other/')
    expect(bad.preventDefault).toHaveBeenCalledTimes(2)
    const ok = { preventDefault: vi.fn() }
    on['will-navigate'](ok, 'http://127.0.0.1:9782/apps/demo/x.html')
    expect(ok.preventDefault).not.toHaveBeenCalled()
    const wv = { preventDefault: vi.fn() }
    on['will-attach-webview'](wv)
    expect(wv.preventDefault).toHaveBeenCalled()
  })
})

describe('isPublishedAppWindow', () => {
  it('is false for unknown windows', () => {
    expect(isPublishedAppWindow({})).toBe(false)
  })
})
