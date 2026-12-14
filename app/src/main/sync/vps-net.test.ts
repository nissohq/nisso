// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { newMacDeviceKey } from '../../core/auth/keys'
import { newPairSecrets } from '../../core/sync/pair'
import { SYNC_TAILNET_SESSIONS, vpsNet, withTailnetFallback } from './vps-net'

const O = 'https://203.0.113.7'
const fail = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } })

describe('withTailnetFallback (§7.6)', () => {
  it('a certificate or connection failure goes to the tailnet name; an answer, a timeout or another host never does', async () => {
    const seen: string[] = []
    let err: unknown = fail('CERT_HAS_EXPIRED')
    const base = vi.fn(async (u: string) => {
      seen.push(u)
      if (u.startsWith(O) && err) throw err
      return new Response('ok')
    })
    const f = withTailnetFallback(O, 'vps.tail1.ts.net', base as unknown as typeof fetch)
    await f(`${O}/api/sync/hello`)
    expect(seen).toEqual([`${O}/api/sync/hello`, 'https://vps.tail1.ts.net/api/sync/hello'])
    err = new DOMException('timeout', 'TimeoutError')
    await expect(f(`${O}/api/sync/hello`)).rejects.toThrow('timeout')
    err = null
    await f(`${O}/x`)
    expect(seen.filter((u) => u.includes('ts.net'))).toHaveLength(1)
  })
})

describe('vpsNet', () => {
  const key = newMacDeviceKey()
  const pair = { ...newPairSecrets(), hubUrl: 'https://vps.tail1.ts.net', hubId: 'v', deviceId: '0123456789abcdef', deviceKey: key.privateKey }
  const tailnet = { transport: 'tailnet' as const, tailnetName: 'vps.tail1.ts.net' }

  it('a 0.3.0 tailnet VPS gets no session; with phase 5 on it does, when this Mac has a key', () => {
    expect(SYNC_TAILNET_SESSIONS).toBe(false)
    expect(vpsNet(pair, tailnet, fetch).auth).toBeNull()
    expect(vpsNet(pair, tailnet, fetch, true).auth).not.toBeNull()
    expect(vpsNet({ ...pair, deviceId: undefined, deviceKey: undefined }, tailnet, fetch, true).auth).toBeNull()
  })
})
