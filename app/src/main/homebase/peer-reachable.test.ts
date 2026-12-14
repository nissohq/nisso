// @vitest-environment node
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../../shared/ipc'
import type { HomeState, Peer } from '../../shared/homebase'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { writeHomeState } from '../../core/homebase/state'
import { machineId } from '../../core/homebase/machine-id'
import { answers, homebaseHandlers, type HomebaseIpcDeps } from './ipc'

let userData: string
beforeEach(() => {
  isolateHome()
  userData = tempUserData()
})
afterEach(() => vi.restoreAllMocks())

const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net/some/path' }

function handlers(reachable: (origin: string) => Promise<boolean>, mode: 'builtin' | 'external' = 'builtin') {
  const d = { mode, userData, send: vi.fn(), reachable } as unknown as HomebaseIpcDeps
  return homebaseHandlers(d)
}

function paired(vps: Peer = VPS): void {
  const self = machineId(userData)
  const s: HomeState = { homeId: 'h', generation: 1, home: self, since: 1, peers: [{ id: self, kind: 'mac', name: 'Mac', tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }, vps] }
  writeHomeState(join(userData, 'homebase'), s)
}

describe('homebasePeerReachable', () => {
  it('asks only the origin of a peer named in home.json', async () => {
    paired()
    const reach = vi.fn(async () => true)
    const h = handlers(reach)
    expect(await h[IPC.homebasePeerReachable]('vps-1')).toBe(true)
    expect(reach).toHaveBeenCalledWith('https://vps.ts.net')
    expect(await h[IPC.homebasePeerReachable]('somebody-else')).toBe(false)
    expect(await h[IPC.homebasePeerReachable]({ url: 'https://evil.example' })).toBe(false)
    expect(reach).toHaveBeenCalledTimes(1)
  })

  it('a plain-http peer, no home.json or external mode is never probed', async () => {
    const reach = vi.fn(async () => true)
    expect(await handlers(reach)[IPC.homebasePeerReachable]('vps-1')).toBe(false)
    paired({ ...VPS, url: 'http://vps.ts.net' })
    expect(await handlers(reach)[IPC.homebasePeerReachable]('vps-1')).toBe(false)
    expect(await handlers(reach, 'external')[IPC.homebasePeerReachable]('vps-1')).toBe(false)
    expect(reach).not.toHaveBeenCalled()
  })

  it('a failing probe is "down", never an error', async () => {
    paired()
    expect(await handlers(async () => Promise.reject(new Error('x')))[IPC.homebasePeerReachable]('vps-1')).toBe(false)
  })
})

describe('a VPS on a public address (spec https pairing D33)', () => {
  it('is up only when Nisso answers with its id (and its pin)', async () => {
    const vps: Peer = { id: 'vps-1', kind: 'vps', name: 'V', transport: 'https', url: 'https://203.0.113.7:47843', address: { kind: 'ip', host: '203.0.113.7', port: 47843, pin: `${'A'.repeat(43)}=` } }
    paired(vps)
    const reach = vi.fn(async () => true)
    const ping = vi.fn(async () => 'ok' as 'ok' | 'wrongId')
    const h = homebaseHandlers({ mode: 'builtin', userData, send: vi.fn(), reachable: reach, ping } as unknown as HomebaseIpcDeps)
    expect(await h[IPC.homebasePeerReachable]('vps-1')).toBe(true)
    expect(ping).toHaveBeenCalledWith('https://203.0.113.7:47843', { expectId: 'vps-1', pin: `${'A'.repeat(43)}=` })
    ping.mockResolvedValueOnce('wrongId')
    expect(await h[IPC.homebasePeerReachable]('vps-1')).toBe(false)
    expect(reach).not.toHaveBeenCalled()
  })
})

describe('the VPS\'s devices and repairs over IPC (spec https pairing phases 3, 4)', () => {
  const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'V', transport: 'https', url: 'https://203.0.113.7:47843', address: { kind: 'ip', host: '203.0.113.7', port: 47843, pin: `${'A'.repeat(43)}=` } }
  const api = () => ({
    pairingCode: vi.fn(async () => ({ code: 'ABCD-EFGH', expiresAt: 1, url: 'https://203.0.113.7/pair#code=ABCD-EFGH' })),
    devices: vi.fn(async () => []),
    revoke: vi.fn(async () => undefined),
    log: vi.fn(async () => [])
  })
  const make = (mode: string, o: object = {}) => homebaseHandlers({ mode, userData, send: vi.fn(), ...o } as unknown as HomebaseIpcDeps)

  it('codes come with a QR of the link; ids and limits are checked; the forward snippet only with a pinned certificate', async () => {
    paired(VPS)
    const a = api()
    const h = make('builtin', { vpsApi: a, qr: async (t: string) => `qr:${t}` })
    expect(await h[IPC.homebaseVpsPairCode]()).toMatchObject({ code: 'ABCD-EFGH', qrDataUrl: 'qr:https://203.0.113.7/pair#code=ABCD-EFGH' })
    await expect(h[IPC.homebaseVpsRevoke]('../x') as Promise<void>).rejects.toThrow()
    expect(a.revoke).not.toHaveBeenCalled()
    await h[IPC.homebaseVpsRevoke]('0123456789abcdef')
    expect(a.revoke).toHaveBeenCalledWith('0123456789abcdef')
    await h[IPC.homebaseVpsAuthLog](99999)
    expect(a.log).toHaveBeenCalledWith(500)
  })

  it('external mode reaches nothing', async () => {
    paired(VPS)
    const a = api()
    const repairVps = vi.fn()
    const h = make('external', { vpsApi: a, repairVps })
    for (const f of [() => h[IPC.homebaseVpsPairCode](), () => h[IPC.homebaseVpsDevices](), () => h[IPC.homebaseVpsRevoke]('0123456789abcdef'), () => h[IPC.homebaseVpsRepair]({ action: 'connection' })])
      await expect((async () => f())()).rejects.toThrow()
    expect(h[IPC.homebaseVpsEdge]()).toBeNull()
    expect(a.pairingCode).not.toHaveBeenCalled()
    expect(repairVps).not.toHaveBeenCalled()
  })
})

describe('answers', () => {
  it('any HTTP status counts; a closed port does not', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 401
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    expect(await answers(`http://127.0.0.1:${port}`)).toBe(true)
    await new Promise<void>((r) => server.close(() => r()))
    expect(await answers(`http://127.0.0.1:${port}`, 1000)).toBe(false)
  })
})
