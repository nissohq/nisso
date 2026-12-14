// @vitest-environment node
import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/nisso-test', on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] }, dialog: {}, shell: {}, safeStorage: {}, powerMonitor: {} }))

import { printablePage } from './wiring'

it('a printed document loads nothing from outside: only embedded images and its own styles', () => {
  const page = printablePage('<!doctype html><html><head><title>x</title></head><body><img src="https://evil.example/p.png"></body></html>')
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)
  expect(csp?.[1]).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'")
  // Before anything of the document, so nothing can load ahead of the policy.
  expect(page.indexOf('<meta http-equiv')).toBe('<!doctype html>'.length)
  expect(page.indexOf('evil.example')).toBeGreaterThan(page.indexOf('Content-Security-Policy'))
})
