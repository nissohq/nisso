// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverBaseUrl } from './discovery'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ledger-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function ledger(entries: unknown): string {
  const p = join(dir, 'spawn-ledger.json')
  writeFileSync(p, JSON.stringify(entries))
  return p
}

describe('discoverBaseUrl', () => {
  it('uses dashboard entry host/port', async () => {
    const p = ledger([
      { pid: 1, purpose: 'mcp-helper', host: '', port: null },
      { pid: 5876, purpose: 'dashboard', host: '127.0.0.1', port: 9119, profile: '' }
    ])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9119')
  })

  it('uses a non-default dashboard port', async () => {
    const p = ledger([{ purpose: 'dashboard', host: '127.0.0.1', port: 9200 }])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9200')
  })

  it('falls back when ledger missing or has no dashboard', async () => {
    expect(await discoverBaseUrl(join(dir, 'nope.json'))).toBe('http://127.0.0.1:9119')
    const p = ledger([{ purpose: 'mcp-helper', host: '', port: null }])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9119')
  })

  it('ignores entries with null port', async () => {
    const p = ledger([{ purpose: 'dashboard', host: '127.0.0.1', port: null }])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9119')
  })

  it('falls back on corrupt JSON and non-array ledger', async () => {
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{not json')
    expect(await discoverBaseUrl(bad)).toBe('http://127.0.0.1:9119')
    expect(await discoverBaseUrl(ledger({}))).toBe('http://127.0.0.1:9119')
  })

  it('brackets IPv6 hosts', async () => {
    const p = ledger([{ purpose: 'dashboard', host: '::1', port: 9119 }])
    expect(await discoverBaseUrl(p)).toBe('http://[::1]:9119')
  })

  it('maps wildcard hosts to loopback', async () => {
    expect(await discoverBaseUrl(ledger([{ purpose: 'dashboard', host: '0.0.0.0', port: 9300 }]))).toBe('http://127.0.0.1:9300')
    expect(await discoverBaseUrl(ledger([{ purpose: 'dashboard', host: '::', port: 9300 }]))).toBe('http://[::1]:9300')
  })

  it('defaults empty or missing host to 127.0.0.1', async () => {
    expect(await discoverBaseUrl(ledger([{ purpose: 'dashboard', host: '', port: 9301 }]))).toBe('http://127.0.0.1:9301')
    expect(await discoverBaseUrl(ledger([{ purpose: 'dashboard', port: 9302 }]))).toBe('http://127.0.0.1:9302')
  })

  it('skips invalid ports', async () => {
    const p = ledger([
      { purpose: 'dashboard', host: '127.0.0.1', port: 0 },
      { purpose: 'dashboard', host: '127.0.0.1', port: 70000 },
      { purpose: 'dashboard', host: '127.0.0.1', port: 9400 }
    ])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9400')
  })

  it('falls back when host yields an invalid URL', async () => {
    const p = ledger([{ purpose: 'dashboard', host: 'bad host/x', port: 9119 }])
    expect(await discoverBaseUrl(p)).toBe('http://127.0.0.1:9119')
  })
})
