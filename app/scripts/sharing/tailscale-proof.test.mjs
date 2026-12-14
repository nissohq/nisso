// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { parseArgs, hasEntry, isOurs, printable, parseStatus } from './tailscale-proof.mjs'

const status = (proxy, port = 19991) => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`mac.pelda.ts.net:${port}`]: { Handlers: { '/': { Proxy: proxy } } } }
})

describe('parseArgs', () => {
  it('reads both ports', () => {
    expect(parseArgs(['--port', '19990', '--https', '19991'])).toEqual({ port: 19990, https: 19991 })
  })
  it('refuses a missing or non-numeric port', () => {
    expect(() => parseArgs(['--port', '19990'])).toThrow()
    expect(() => parseArgs(['--https', '19991'])).toThrow()
    expect(() => parseArgs(['--port', 'abc', '--https', '1'])).toThrow()
    expect(() => parseArgs(['--port', '1', '--https', '--x'])).toThrow()
  })
})

describe('hasEntry / isOurs', () => {
  it('sees no entry in an empty status', () => {
    expect(hasEntry({}, 19991)).toBe(false)
    expect(isOurs({}, 19991, 19990)).toBe(false)
  })
  it('recognises its own loopback target', () => {
    expect(hasEntry(status('http://127.0.0.1:19990'), 19991)).toBe(true)
    expect(isOurs(status('http://127.0.0.1:19990'), 19991, 19990)).toBe(true)
    expect(isOurs(status('http://127.0.0.1:19990/'), 19991, 19990)).toBe(true)
  })
  it('never claims someone else\'s entry', () => {
    expect(isOurs(status('http://127.0.0.1:8080'), 19991, 19990)).toBe(false)
    expect(isOurs(status('http://127.0.0.1:19990/api'), 19991, 19990)).toBe(false)
    expect(isOurs(status('http://10.0.0.5:19990'), 19991, 19990)).toBe(false)
    expect(isOurs(status('http://127.0.0.1:19990'), 443, 19990)).toBe(false)
  })
  it('does not claim a port with a mix of targets', () => {
    const s = status('http://127.0.0.1:19990')
    s.Web['mac.pelda.ts.net:19991'].Handlers['/x'] = { Proxy: 'http://127.0.0.1:9' }
    expect(isOurs(s, 19991, 19990)).toBe(false)
  })
})

describe('printable', () => {
  it('replaces anything outside printable ASCII with ?', () => {
    expect(printable('a@b.c')).toBe('a@b.c')
    expect(printable('a\x1b[31m\nb\u00e9\u202e')).toBe('a?[31m?b??')
  })
  it('caps at 200 characters', () => {
    expect(printable('x'.repeat(500))).toHaveLength(200)
  })
})

describe('parseStatus', () => {
  it('keeps {} fine', () => {
    expect(parseStatus('{}\n')).toEqual({})
  })
  it('refuses empty and unreadable output', () => {
    expect(() => parseStatus('')).toThrow()
    expect(() => parseStatus('  \n')).toThrow()
    expect(() => parseStatus('not json')).toThrow()
  })
})
