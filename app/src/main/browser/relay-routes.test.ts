import { describe, expect, it } from 'vitest'
import { heldRefusal, SecretBook, heldAllows, heldEventAllowed, hostAllowed, maskRelayUrl, originAllowed, parseRelayPath, relayUrl } from './relay-routes'

const S = 'a'.repeat(64)
const S2 = 'b'.repeat(64)

describe('parseRelayPath', () => {
  it('the five shapes', () => {
    expect(parseRelayPath(`/cdp/${S}/json/version`)).toEqual({ kind: 'version', secret: S })
    expect(parseRelayPath(`/cdp/${S}/json`)).toEqual({ kind: 'list', secret: S })
    expect(parseRelayPath(`/cdp/${S}/json/list`)).toEqual({ kind: 'list', secret: S })
    expect(parseRelayPath(`/cdp/${S}/devtools/browser/b1`)).toEqual({ kind: 'browser', secret: S, id: 'b1' })
    expect(parseRelayPath(`/cdp/${S}/devtools/page/T-1`)).toEqual({ kind: 'page', secret: S, targetId: 'T-1' })
    expect(parseRelayPath(`/cdp/${S}/json/version?x=1`)).toEqual({ kind: 'version', secret: S })
  })

  it('encoded slashes, dot segments, doubled slashes and odd secrets are refused', () => {
    for (const p of [
      `/cdp/${S}%2Fjson/version`,
      `/cdp/${S}/devtools/browser/%2e%2e`,
      `/cdp/${S}/../json/version`,
      `/cdp/${S}/./json/version`,
      `/cdp/${S}//json/version`,
      `/cdp/${S}/devtools/browser/..`,
      `/cdp/${S.toUpperCase()}/json/version`,
      `/cdp/${S.slice(1)}/json/version`,
      `/cdp//json/version`,
      `/CDP/${S}/json/version`,
      `/cdp/${S}/devtools/browser/a/b`,
      `/cdp/${S}/devtools/other/x`,
      `/cdp/${S}`,
      `/json/version`,
      `cdp/${S}/json`,
      `/cdp/${S}\\json`,
      undefined
    ]) expect(parseRelayPath(p), String(p)).toBeNull()
  })
})

describe('Host and Origin', () => {
  it('only our loopback name and port', () => {
    expect(hostAllowed('127.0.0.1:9178', 9178)).toBe(true)
    expect(hostAllowed('localhost:9178', 9178)).toBe(true)
    expect(hostAllowed('127.0.0.1:9179', 9178)).toBe(false)
    expect(hostAllowed('evil.example:9178', 9178)).toBe(false)
    expect(hostAllowed('127.0.0.1', 9178)).toBe(false)
    expect(hostAllowed(undefined, 9178)).toBe(false)
  })
  it('any Origin is refused, null too', () => {
    expect(originAllowed(undefined)).toBe(true)
    expect(originAllowed('null')).toBe(false)
    expect(originAllowed('http://127.0.0.1:9178')).toBe(false)
    expect(originAllowed('devtools://devtools')).toBe(false)
  })
})

describe('SecretBook', () => {
  it('maps a secret to its profile only', () => {
    const book = new SecretBook(() => ({ default: S, mira: S2 }))
    expect(book.profileOf(S)).toBe('default')
    expect(book.profileOf(S2)).toBe('mira')
    expect(book.profileOf('c'.repeat(64))).toBeNull()
    expect(book.profileOf(S.slice(0, 10))).toBeNull()
    expect(book.profileOf('')).toBeNull()
  })
})

describe('heldAllows', () => {
  it('only setup, domain switches and the snapshot reads pass', () => {
    for (const m of [
      'Page.captureScreenshot', 'Page.enable', 'Runtime.enable', 'Network.enable', 'Network.disable', 'Fetch.disable',
      'Target.attachToTarget', 'Target.detachFromTarget', 'Target.getTargets', 'Target.getTargetInfo', 'Browser.getVersion'
    ]) expect(heldAllows(m), m).toBe(true)
  })
  it('anything that mutates, any live read, Fetch, and anything unknown is refused', () => {
    for (const m of [
      'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.dispatchTouchEvent', 'Page.navigate', 'Page.reload',
      'Page.navigateToHistoryEntry', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'DOM.setAttributeValue', 'DOM.setFileInputFiles',
      'DOM.setOuterHTML', 'Emulation.setDeviceMetricsOverride', 'Target.createTarget', 'Target.closeTarget', 'Target.activateTarget',
      'Network.setCookie', 'Storage.clearDataForOrigin', 'Fetch.continueRequest', 'Foo.bar', 'enable',
      // live reads would show what Anna types or where he signs in
      'DOM.getDocument', 'DOM.getOuterHTML', 'DOM.querySelector', 'Accessibility.getFullAXTree', 'Network.getCookies',
      'Network.getRequestPostData', 'Network.getResponseBody', 'Page.getNavigationHistory', 'Page.getFrameTree',
      'Fetch.enable', 'Network.setRequestInterception'
    ]) expect(heldAllows(m), m).toBe(false)
  })
  it('only a dead tab is reported while held', () => {
    for (const m of ['Inspector.detached', 'Inspector.targetCrashed']) expect(heldEventAllowed(m), m).toBe(true)
    for (const m of ['Network.requestWillBeSent', 'Fetch.requestPaused', 'Page.screencastFrame', 'Runtime.consoleAPICalled', 'DOM.attributeModified', 'Page.frameNavigated'])
      expect(heldEventAllowed(m), m).toBe(false)
  })
  it('the refusal is an English instruction naming the owner', () => {
    expect(heldRefusal()).toMatch(/^Anna is using this tab right now\./)
  })
})

it('relayUrl and its mask', () => {
  const u = relayUrl(9178, S, 'b1')
  expect(u).toBe(`ws://127.0.0.1:9178/cdp/${S}/devtools/browser/b1`)
  expect(maskRelayUrl(`failed: ${u}`)).toBe('failed: ws://127.0.0.1:9178/cdp/<secret>/devtools/browser/b1')
})
