// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { allowPermission, allowViewPermission, permissionHandlers } from './permissions'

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
    for (const p of ['clipboard-read', 'media', 'display-capture', 'geolocation', 'notifications', 'openExternal', 'fullscreen', 'unknown']) {
      expect(allowPermission(p, top(prod.rendererUrl), prod), p).toBe(false)
    }
  })

  it('the microphone: for the top frame of our renderer, in the request (mediaTypes) and in the check (mediaType)', () => {
    for (const own of [prod, dev]) {
      expect(allowPermission('media', { ...top(own.rendererUrl), mediaTypes: ['audio'] }, own)).toBe(true)
      expect(allowPermission('media', { ...top(own.rendererUrl), mediaType: 'audio' }, own)).toBe(true)
    }
    expect(allowPermission('media', { ...top(`${prod.rendererUrl}?view=edge-chat`), mediaTypes: ['audio'] }, prod)).toBe(true)
  })
  it("a pane's iframe gets no microphone, and nobody gets the camera", () => {
    for (const url of [prod.rendererUrl, 'http://localhost:3000/']) {
      expect(allowPermission('media', { isMainFrame: false, requestingUrl: url, mediaTypes: ['audio'] }, prod)).toBe(false)
      expect(allowPermission('media', { isMainFrame: false, requestingUrl: url, mediaType: 'audio' }, prod)).toBe(false)
    }
    expect(allowPermission('media', { ...top('http://localhost:3000/'), mediaTypes: ['audio'] }, prod)).toBe(false)
    for (const mediaTypes of [['video'], ['audio', 'video'], ['video', 'audio'], []]) expect(allowPermission('media', { ...top(prod.rendererUrl), mediaTypes }, prod), String(mediaTypes)).toBe(false)
    for (const mediaType of ['video', 'unknown']) expect(allowPermission('media', { ...top(prod.rendererUrl), mediaType }, prod), mediaType).toBe(false)
  })
})

describe('permissionHandlers', () => {
  const request = (h: ReturnType<typeof permissionHandlers>, permission: string, details: object) =>
    new Promise<boolean>((resolve) => h.request(null, permission, resolve, { ...top(prod.rendererUrl), ...details }))

  it('asks macOS for the microphone once we would give it, and passes its answer on', async () => {
    const askMac = vi.fn(async () => true)
    const h = permissionHandlers((p, f) => allowPermission(p, f, prod), askMac)
    expect(await request(h, 'media', { mediaTypes: ['audio'] })).toBe(true)
    expect(askMac).toHaveBeenCalledOnce()
    askMac.mockResolvedValue(false)
    expect(await request(h, 'media', { mediaTypes: ['audio'] })).toBe(false)
    askMac.mockRejectedValue(new Error('x'))
    expect(await request(h, 'media', { mediaTypes: ['audio'] })).toBe(false)
  })
  it('asks macOS for nothing else', async () => {
    const askMac = vi.fn(async () => true)
    const h = permissionHandlers((p, f) => allowPermission(p, f, prod), askMac)
    expect(await request(h, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false)
    expect(await request(h, 'clipboard-sanitized-write', {})).toBe(true)
    expect(h.check(null, 'media', '', { ...top(prod.rendererUrl), mediaType: 'audio' })).toBe(true)
    expect(askMac).not.toHaveBeenCalled()
  })
})

describe("the view of the owner's other machine", () => {
  const home = 'https://vps.example:8443'
  it('gives its own page the microphone, nothing else of the kind, and leaves the other permissions as they were', () => {
    expect(allowViewPermission('media', { ...top(`${home}/mobile.html?view=1`), mediaTypes: ['audio'] }, home)).toBe(true)
    expect(allowViewPermission('media', { ...top(`${home}/mobile.html`), mediaTypes: ['audio', 'video'] }, home)).toBe(false)
    expect(allowViewPermission('media', { isMainFrame: false, requestingUrl: `${home}/mobile.html`, mediaTypes: ['audio'] }, home)).toBe(false)
    expect(allowViewPermission('media', { ...top('https://evil.example/'), mediaTypes: ['audio'] }, home)).toBe(false)
    expect(allowViewPermission('notifications', top(`${home}/mobile.html`), home)).toBe(true)
  })
})
