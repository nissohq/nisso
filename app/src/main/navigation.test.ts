// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { allowNavigation, refuseFrameNavigation } from './navigation'

describe('allowNavigation', () => {
  it('allows reloading the current URL', () => {
    expect(allowNavigation('file:///app/out/renderer/index.html', 'file:///app/out/renderer/index.html')).toBe(true)
  })
  it('allows the dev renderer origin', () => {
    expect(allowNavigation('http://localhost:5173/', 'http://localhost:5173/', 'http://localhost:5173/')).toBe(true)
    expect(allowNavigation('http://localhost:5173/x', 'http://localhost:5173/', 'http://localhost:5173/')).toBe(true)
  })
  it('blocks everything else', () => {
    expect(allowNavigation('https://evil.example/', 'file:///a/index.html')).toBe(false)
    expect(allowNavigation('http://localhost:5174/', 'http://localhost:5173/', 'http://localhost:5173/')).toBe(false)
    expect(allowNavigation('http://localhost:5173/', 'file:///a/index.html')).toBe(false)
    expect(allowNavigation('not a url', 'file:///a/index.html', 'http://localhost:5173/')).toBe(false)
  })
})

describe('refuseFrameNavigation (dev: a pane frame must not load the renderer itself)', () => {
  const dev = 'http://localhost:5173/'
  it('refuses a subframe navigating to the dev renderer origin', () => {
    expect(refuseFrameNavigation('http://localhost:5173/', false, dev)).toBe(true)
    expect(refuseFrameNavigation('http://LOCALHOST:5173/src/x.html?a#b', false, dev)).toBe(true)
  })
  it('lets other local pages, the main frame, and a packaged build (no dev url) through', () => {
    expect(refuseFrameNavigation('http://localhost:5174/', false, dev)).toBe(false)
    expect(refuseFrameNavigation('http://127.0.0.1:5173/', false, dev)).toBe(false)
    expect(refuseFrameNavigation('http://localhost:5173/', true, dev)).toBe(false)
    expect(refuseFrameNavigation('http://localhost:5173/', false, undefined)).toBe(false)
  })
  it('refuses an unparsable url in dev', () => {
    expect(refuseFrameNavigation('not a url', false, dev)).toBe(true)
  })
})
