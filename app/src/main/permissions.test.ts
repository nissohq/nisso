// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { allowPermission } from './permissions'

const prod = { rendererUrl: 'file:///Applications/Nisso.app/Contents/Resources/app.asar/out/renderer/index.html' }
const dev = { rendererUrl: 'http://localhost:5173/' }
const top = (requestingUrl: string) => ({ isMainFrame: true, requestingUrl })

describe('allowPermission', () => {
  it('allows clipboard-sanitized-write for the top frame of our renderer', () => {
    expect(allowPermission('clipboard-sanitized-write', top(prod.rendererUrl), prod)).toBe(true)
    expect(allowPermission('clipboard-sanitized-write', top(prod.rendererUrl + '#/files'), prod)).toBe(true)
    expect(allowPermission('clipboard-sanitized-write', top('http://localhost:5173/index.html'), dev)).toBe(true)
  })
  it('denies it for a subframe, another page or a missing url', () => {
    expect(allowPermission('clipboard-sanitized-write', { isMainFrame: false, requestingUrl: prod.rendererUrl }, prod)).toBe(false)
    expect(allowPermission('clipboard-sanitized-write', { isMainFrame: false, requestingUrl: 'http://localhost:3000/' }, prod)).toBe(false)
    expect(allowPermission('clipboard-sanitized-write', top('file:///tmp/evil.html'), prod)).toBe(false)
    expect(allowPermission('clipboard-sanitized-write', top('http://localhost:5174/'), dev)).toBe(false)
    expect(allowPermission('clipboard-sanitized-write', { isMainFrame: true }, prod)).toBe(false)
    expect(allowPermission('clipboard-sanitized-write', top('not a url'), prod)).toBe(false)
  })
  it('denies every other permission, even for our own top frame', () => {
    for (const p of ['clipboard-read', 'media', 'geolocation', 'notifications', 'openExternal', 'fullscreen', 'unknown']) {
      expect(allowPermission(p, top(prod.rendererUrl), prod), p).toBe(false)
    }
  })
})
