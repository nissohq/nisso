// @vitest-environment node
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { defaultAuthorizedKeysPath, REMOTE_LOGIN_SETTINGS_URL, remoteLoginOn, tcpConnect } from './remote-login'

describe('remote login', () => {
  it('remote login probe', async () => {
    const calls: [string, number][] = []
    expect(await remoteLoginOn(async (h, p) => (calls.push([h, p]), true))).toBe(true)
    expect(await remoteLoginOn(async () => false)).toBe(false)
    expect(await remoteLoginOn(async () => Promise.reject(new Error('ECONNREFUSED')))).toBe(false)
    expect(calls).toEqual([['127.0.0.1', 22]])
    expect(REMOTE_LOGIN_SETTINGS_URL).toBe('x-apple.systempreferences:com.apple.Sharing-Settings.extension')
  })

  it('tcp connect answers true for a listening loopback port and false for a closed one', async () => {
    const srv = net.createServer((s) => s.end())
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as net.AddressInfo).port
    expect(await tcpConnect('127.0.0.1', port)).toBe(true)
    await new Promise<void>((r) => srv.close(() => r()))
    expect(await tcpConnect('127.0.0.1', port)).toBe(false)
  })

  it('the default authorized_keys path resolver is never called in tests', () => {
    // Any call under the test runner throws, so no test can reach the real ~/.ssh by accident.
    expect(() => defaultAuthorizedKeysPath()).toThrow(/never in tests/)
  })
})
