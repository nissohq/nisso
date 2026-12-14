// @vitest-environment node
// Spec https pairing phase 4: migration of a 0.3.0 (schema 2, Tailscale) VPS and the repairs, over a fake SSH.
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PingState } from '../../core/auth/ping'
import type { Exec } from '../../core/exec'
import { readHomeState } from '../../core/homebase/state'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { readClientPair, writeClientPair, type ClientPair } from '../../core/sync/pair'
import type { Peer } from '../../shared/homebase'
import { decodeError } from '../../shared/i18n/errors'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { readVpsTarget, withAltHost } from './add-vps'
import { changeVpsAddress, publishVps, rechooseEdge, repairConnection, rotateSyncKey, type VpsRepairDeps } from './vps-repair'

const VPS_ID = '11111111-2222-4333-8444-555555555555'
const MAC_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const PIN = `${'A'.repeat(43)}=`
const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIHostKey'
const box = { seal: (p: string) => Buffer.from(`sealed:${p}`), open: (b: Buffer) => b.toString().replace(/^sealed:/, '') }
const FREE = { p443: false, p80: false, ts443: false, p47843: false, p47805: false, p47880: false, ufw: true, publicListeners: false, passwordAuth: false, ips: '100.101.1.2 203.0.113.7' }

let ud: string
let probe: Record<string, unknown>
let hasEdge: boolean
let own: boolean
let remoteId: string
let runs: { target: SshTarget; argv: string[]; stdin?: string }[]

const ssh: SshTransport = {
  run: async (target, argv, stdin) => {
    runs.push({ target, argv, stdin })
    const cmd = argv.join(' ')
    const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
    if (cmd.includes('"p443"')) return out(JSON.stringify(probe))
    if (cmd.includes('test -x')) return out(hasEdge ? 'yes\n' : '')
    if (cmd.includes('echo own')) return out(own ? 'own\n' : '')
    if (cmd.includes('devices add')) return out(JSON.stringify({ deviceId: 'fedcba9876543210' }))
    if (cmd.includes('edge selfsign')) return out(JSON.stringify({ pin: PIN, notAfter: 1 }))
    if (cmd.endsWith('move info')) return out(JSON.stringify({ id: remoteId }))
    return out('null')
  },
  push: async () => undefined,
  pull: async () => undefined
}
const cmds = () => runs.map((r) => r.argv.join(' '))

const TAILNET: Peer = { id: VPS_ID, kind: 'vps', name: 'Anna VPS', tailnetName: 'anna-home.tail1234.ts.net', url: 'https://anna-home.tail1234.ts.net' }
const HTTPS: Peer = { id: VPS_ID, kind: 'vps', name: 'Anna VPS', transport: 'https', url: 'https://203.0.113.7', address: { kind: 'ip', host: '203.0.113.7', port: 443 } }
const MAC = { id: MAC_ID, kind: 'mac', name: 'mac', tailnetName: 'mac.tail1234.ts.net', url: 'https://mac.tail1234.ts.net' }

function home(vps: Peer, pair: Partial<ClientPair>, host: string) {
  const dir = join(ud, 'homebase')
  fs.mkdirSync(dir, { recursive: true })
  // Written as 0.3.0 writes it (schema 2, no transport).
  fs.writeFileSync(join(dir, 'home.json'), JSON.stringify({ schema: vps.transport === 'https' ? 3 : 2, homeId: 'h', generation: 4, home: MAC_ID, since: 1, mode: 'shared', peers: [MAC, vps] }))
  fs.writeFileSync(join(dir, 'vps.json'), JSON.stringify({ peerId: VPS_ID, host, user: 'root', keyFile: '/tmp/k/id' }))
  fs.writeFileSync(join(dir, 'known_hosts'), `${host} ssh-ed25519 ${KEY}\n`)
  writeClientPair(ud, box, { token: 't'.repeat(43), key: Buffer.alloc(32, 1).toString('base64'), hubUrl: vps.url, hubId: VPS_ID, ...pair })
}
const keyscan = (key = KEY): Exec => async (_f, args) => ({ code: 0, stdout: `${args.at(-1)} ssh-ed25519 ${key}\n`, stderr: '' })
const deps = (o: Partial<VpsRepairDeps> & { ping?: PingState } = {}): VpsRepairDeps => ({
  ssh, exec: keyscan(), userData: ud, appId: 'hermesapp', box, self: { id: MAC_ID, name: 'mac' }, update: vi.fn(async () => undefined), resolve4: async () => ['203.0.113.7'],
  waitPing: vi.fn(async () => o.ping ?? 'ok'), ...o
})
const vpsPeer = () => readHomeState(join(ud, 'homebase'))!.peers.find((p) => p.id === VPS_ID)!
const snapshot = () => ['home.json', 'vps.json', 'known_hosts'].map((f) => fs.readFileSync(join(ud, 'homebase', f), 'utf8'))

beforeEach(() => {
  isolateHome()
  ud = tempUserData()
  probe = FREE
  hasEdge = false
  own = false
  remoteId = VPS_ID
  runs = []
})

describe('"Also reach the VPS without Tailscale" (§8.7)', () => {
  beforeEach(() => home(TAILNET, {}, 'anna-home.tail1234.ts.net'))

  it('updates the VPS first, sets the edge up beside Tailscale, checks it from here, then switches', async () => {
    const before = readClientPair(ud, box)!
    const d = deps({ waitPing: vi.fn(async () => (expect(vpsPeer().transport).not.toBe('https'), 'ok' as const)) })
    expect(await publishVps({}, d)).toEqual({ url: 'https://203.0.113.7', changed: true, phonesOk: true })
    expect(d.update).toHaveBeenCalledTimes(1)
    // The public address, not the tailnet one; the VPS's id is asked for.
    expect(d.waitPing).toHaveBeenCalledWith('https://203.0.113.7', { expectId: VPS_ID, pin: null })
    expect(vpsPeer()).toMatchObject({ transport: 'https', url: 'https://203.0.113.7', tailnetName: TAILNET.tailnetName, address: { kind: 'ip', host: '203.0.113.7', port: 443 } })
    expect(readClientPair(ud, box)).toMatchObject({ hubUrl: 'https://203.0.113.7', token: before.token, key: before.key, deviceId: 'fedcba9876543210' })
    // SSH stays on the tailnet name, with the public host as the way back (same host key).
    expect(readVpsTarget(ud)).toMatchObject({ host: 'anna-home.tail1234.ts.net', altHost: '203.0.113.7' })
    expect(fs.readFileSync(join(ud, 'homebase', 'known_hosts'), 'utf8')).toBe(`anna-home.tail1234.ts.net ssh-ed25519 ${KEY}\n203.0.113.7 ssh-ed25519 ${KEY}\n`)
    const all = cmds().join('\n')
    expect(all).not.toMatch(/tailscale (up|down|set|logout|serve (?!status))|ufw --force enable|ufw default|apt-get/)
    // Only our lines of the env are replaced: the owner login (the tailnet gate) stays.
    const env = runs.find((r) => r.argv.join(' ').includes('/etc/default/hermesapp-brain') && r.stdin)!
    expect(env.stdin).toContain('HERMESAPP_PUBLIC_ORIGINS=https://203.0.113.7')
    expect(env.stdin).not.toContain('OWNER_LOGIN')
  })

  it.each([['unreachable', 'homebase.edge.publishUnreachable'], ['noCert', 'homebase.edge.repairNoCert'], ['wrongId', 'homebase.edge.wrongServer']] as const)('%s: nothing on this Mac changes, Tailscale stays in use', async (ping, code) => {
    const before = snapshot().slice(0, 2)
    const pair = readClientPair(ud, box)
    expect(decodeError(await publishVps({}, deps({ ping })).catch((e) => e))?.code).toBe(code)
    expect(snapshot().slice(0, 2)).toEqual(before)
    expect(readClientPair(ud, box)).toEqual(pair)
  })

  it('443 published by Tailscale or taken: 47843; behind NAT the owner names the address', async () => {
    probe = { ...FREE, p443: true, ts443: true }
    expect((await publishVps({}, deps())).url).toBe('https://203.0.113.7:47843')
    home(TAILNET, {}, 'anna-home.tail1234.ts.net')
    probe = { ...FREE, ips: '10.0.0.4 100.101.1.2' }
    expect(decodeError(await publishVps({}, deps()).catch((e) => e))?.code).toBe('homebase.edge.needPublicIp')
    expect((await publishVps({ publicHost: '203.0.113.7' }, deps())).url).toBe('https://203.0.113.7')
  })

  it('a second try after a failed check does not trip over its own edge', async () => {
    own = true
    hasEdge = true
    const d = deps()
    await publishVps({}, d)
    expect(d.update).not.toHaveBeenCalled()
    const list = cmds()
    // Our own edge is stopped before the ports are read for the choice.
    expect(list.map((c) => (c.includes('systemctl stop') ? 'stop' : c.includes('"p443"') ? 'probe' : '')).filter(Boolean)).toEqual(['probe', 'stop', 'probe'])
  })

  it('the repairs of a public address do not apply to a Tailscale VPS', async () => {
    for (const f of [() => rechooseEdge({}, deps()), () => changeVpsAddress('198.51.100.9', deps()), () => repairConnection(deps())])
      expect(decodeError(await f().then(() => null, (e) => e))?.code).toBe('homebase.edge.needsHttps')
    expect(runs).toHaveLength(0)
  })
})

describe('repairs of a VPS on a public address', () => {
  const OLD = { deviceId: '0123456789abcdef', deviceKey: 'old-key' }
  beforeEach(() => {
    home(HTTPS, OLD, '203.0.113.7')
    own = true
    hasEdge = true
  })

  it('"Repair connection" gives this Mac a new device key over SSH; the sync pairing stays', async () => {
    const before = readClientPair(ud, box)!
    await repairConnection(deps())
    const p = readClientPair(ud, box)!
    expect(p).toMatchObject({ token: before.token, key: before.key, deviceId: 'fedcba9876543210' })
    expect(p.deviceKey).not.toBe('old-key')
    expect(JSON.stringify(runs)).not.toContain(p.deviceKey!)
    remoteId = MAC_ID
    expect(decodeError(await repairConnection(deps()).catch((e) => e))?.code).toBe('homebase.edge.wrongServer')
  })

  it('re-choose (§7.6): port 443 was taken by another program, so the address moves; the device key stays', async () => {
    probe = { ...FREE, p443: true }
    const r = await rechooseEdge({}, deps())
    expect(r).toEqual({ url: 'https://203.0.113.7:47843', changed: true, phonesOk: true })
    expect(readClientPair(ud, box)).toMatchObject({ hubUrl: 'https://203.0.113.7:47843', ...OLD })
    expect(cmds().some((c) => c.includes('devices add'))).toBe(false)
  })

  it('both ports taken: pinned; once the owner forwards the requests the pin is dropped and phones can connect', async () => {
    probe = { ...FREE, p443: true, p80: true }
    expect(await rechooseEdge({}, deps())).toMatchObject({ phonesOk: false })
    expect(readClientPair(ud, box)!.pin).toBe(PIN)
    expect(vpsPeer().address).toMatchObject({ port: 47843, pin: PIN })
    expect(await rechooseEdge({ forwarded80: true }, deps())).toEqual({ url: 'https://203.0.113.7:47843', changed: false, phonesOk: true })
    expect(readClientPair(ud, box)!.pin).toBeUndefined()
    expect(vpsPeer().address).toEqual({ kind: 'ip', host: '203.0.113.7', port: 47843 })
  })

  it('a refused check starts the stopped edge again', async () => {
    probe = { ...FREE, p443: true, p47843: true }
    expect(decodeError(await rechooseEdge({}, deps()).catch((e) => e))?.code).toBe('homebase.edge.port47843')
    expect(cmds().at(-1)).toContain('systemctl start')
    expect(vpsPeer()).toEqual(HTTPS)
  })

  it('a new IP (§7.7): only the server with the known host key is accepted', async () => {
    const before = snapshot()
    expect(decodeError(await changeVpsAddress('198.51.100.9', deps({ exec: keyscan('AAAAother') })).catch((e) => e))?.code).toBe('homebase.edge.hostKeyMismatch')
    expect(runs).toHaveLength(0)
    expect(snapshot()).toEqual(before)
    probe = { ...FREE, ips: '198.51.100.9' }
    const r = await changeVpsAddress('198.51.100.9', deps())
    expect(r.url).toBe('https://198.51.100.9')
    expect(runs.every((x) => x.target.host === '198.51.100.9')).toBe(true)
    expect(readVpsTarget(ud)!.host).toBe('198.51.100.9')
    expect(vpsPeer().address).toEqual({ kind: 'ip', host: '198.51.100.9', port: 443 })
    expect(readClientPair(ud, box)).toMatchObject({ hubUrl: 'https://198.51.100.9', ...OLD })
  })

  it('a new sync key goes over stdin only; the device key and address stay (D26)', async () => {
    const before = readClientPair(ud, box)!
    await rotateSyncKey(deps())
    const after = readClientPair(ud, box)!
    expect(after.key).not.toBe(before.key)
    expect(after.token).not.toBe(before.token)
    expect(after).toMatchObject({ hubUrl: before.hubUrl, ...OLD })
    expect(JSON.stringify(runs.map((r) => r.argv))).not.toContain(after.key)
    expect(cmds().at(-1)).toContain('restart hermesapp-brain')
  })
})

describe('withAltHost', () => {
  const T = { host: 'anna-home.tail1234.ts.net', user: 'root', keyFile: '/k', knownHostsFile: '/h', altHost: '203.0.113.7' }
  const fake = (stderr: string, code = 255) => {
    const hosts: string[] = []
    const t: SshTransport = {
      run: async (x) => (hosts.push(x.host), x.host === T.host ? { code, stdout: '', stderr } : { code: 0, stdout: 'ok', stderr: '' }),
      push: async (x) => { hosts.push(x.host); if (x.host === T.host) throw new Error(stderr) },
      pull: async () => undefined
    }
    return { t: withAltHost(t), hosts }
  }
  it('uses the public host only when the first connection could not be made', async () => {
    const a = fake('ssh: Could not resolve hostname anna-home.tail1234.ts.net: nodename nor servname provided')
    expect((await a.t.run(T, ['true'])).stdout).toBe('ok')
    await a.t.push(T, '/a', '/b')
    expect(a.hosts).toEqual([T.host, T.altHost, T.host, T.altHost])
    // The command may have run: never twice.
    const b = fake('Timeout, server anna-home not responding.')
    expect((await b.t.run(T, ['true'])).code).toBe(255)
    const c = fake('ssh: connect to host x', 1)
    expect((await c.t.run(T, ['true'])).code).toBe(1)
    const d = fake('Host key verification failed.')
    expect((await d.t.run(T, ['true'])).code).toBe(255)
    expect([...b.hosts, ...c.hosts, ...d.hosts]).toEqual([T.host, T.host, T.host])
  })
})
