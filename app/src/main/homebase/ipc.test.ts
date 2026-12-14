// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { MoveProgress } from '../../shared/move'
import type { HomeState, Peer, VpsSetupState } from '../../shared/homebase'
import { fixtureEngineHome, isolateHome, snapshotTree, tempUserData } from '../engine/fixtures'
import { readHomeState, writeHomeState } from '../../core/homebase/state'
import { machineId } from '../../core/homebase/machine-id'
import { handsLine } from '../../core/hands/authorized-keys'
import type { Exec } from '../../core/exec'
import { sshTransport } from '../../core/ssh/transport'
import { fingerprintOf } from './host-key'
import { addVps } from './add-vps'
import { VpsSetup } from './vps-setup'
import { homebaseHandlers, keptApart, type HomebaseIpcDeps } from './ipc'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAvw+PHPxOq5YNfX8RsxwoCBo/shkVETSi4tTRaQC786'
const HOME_ID = '0b9f2c1e-4d5a-4c3b-9e8f-1a2b3c4d5e6f'
const AUTH_KEY = 'tskey-auth-kTOPSECRET0123456789'

let home: string
let userData: string
beforeEach(() => {
  home = isolateHome()
  userData = tempUserData()
})
afterEach(() => {
  vi.restoreAllMocks()
})

const progress = (state: 'running' | 'done'): MoveProgress => ({
  steps: { prepare: state, pause: 'pending', backup: 'pending', transfer: 'pending', restore: 'pending', verify: 'pending', switch: 'pending', rest: 'pending' },
  error: null,
  errorParams: {}
})

function deps(over: Partial<HomebaseIpcDeps> = {}) {
  const send = vi.fn()
  const d: HomebaseIpcDeps = {
    mode: 'builtin',
    userData,
    send,
    move: vi.fn(async (_to, _o, onProgress) => {
      onProgress(progress('running'))
      onProgress(progress('done'))
      return 'moved' as const
    }),
    notifyMoved: vi.fn(async () => undefined),
    addVps: vi.fn(async () => undefined),
    deleteResting: vi.fn(async () => undefined),
    afterResolve: vi.fn(),
    hands: {
      remoteLogin: vi.fn(async () => true),
      authorizedKeysFile: () => join(home, 'fake-ssh', 'authorized_keys'),
      vpsPublicKey: vi.fn(async () => `${KEY} hermesapp@vps`),
      cdpPort: () => 9333,
      setRemoteBots: vi.fn(async () => undefined),
      remoteBots: vi.fn(async () => ['coder']),
      openRemoteLoginSettings: vi.fn(async () => undefined)
    },
    ...over
  }
  return { d, send, h: homebaseHandlers(d) }
}

const MAC: Peer = { id: '', kind: 'mac', name: 'Mac', tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net' }
function paired(homeIsVps = true): HomeState {
  const self = machineId(userData)
  const s: HomeState = { homeId: HOME_ID, generation: 3, home: homeIsVps ? VPS.id : self, since: 1, peers: [{ ...MAC, id: self }, VPS] }
  writeHomeState(join(userData, 'homebase'), s)
  return s
}

const VPS_MACHINE = '0b3c6f2e-1d2a-4f5b-8c9d-0e1f2a3b4c5d'

describe('setting up a VPS by chatting', () => {
  const setupOf = (addVps: HomebaseIpcDeps['addVps'], screen = false) =>
    new VpsSetup({
      builtin: true,
      hasVps: () => false,
      hostKey: async () => ({ fingerprint: 'SHA256:x', state: 'new' }),
      probeVps: async () => ({ note: 'free443', port: 443, uses80: true, nat: false, passwordAuth: false, host: '203.0.113.7' }),
      addVps,
      findKey: async () => ({ path: '/k', publicKey: 'p' }),
      ensureKey: async () => ({ path: '/k', publicKey: 'p', created: false }),
      publicKeyOf: async () => 'p',
      bots: () => ['default'],
      screenInUse: () => screen
    })

  it('the card and the form install through the same function', async () => {
    const addVps = vi.fn(async () => undefined)
    const setup = setupOf(addVps)
    const { h } = deps({ addVps, setup })
    await setup.propose('mira', 's1', { host: '203.0.113.7' })
    const shown = async () => {
      const { by: _b, stage: _s, hostKey: _h, probe: _p, error: _e, expiresAt: _x, ...r } = ((await h[IPC.homebaseVpsSetup]()) as VpsSetupState).request!
      return r
    }
    await h[IPC.homebaseVpsSetupConfirm](await shown())
    expect(addVps).not.toHaveBeenCalled()
    await h[IPC.homebaseVpsSetupStart](await shown())
    expect(addVps).toHaveBeenCalledTimes(1)
    await h[IPC.homebaseAddVps]({ host: 'h', user: 'root', keyFile: '/k', tailscaleAuthKey: AUTH_KEY, name: 'x' })
    expect(addVps).toHaveBeenCalledTimes(2)
  })

  it('the form too takes no press while a bot works the screen', async () => {
    const addVps = vi.fn(async () => undefined)
    const { h } = deps({ addVps, setup: setupOf(addVps, true) })
    await expect(h[IPC.homebaseAddVps]({ host: 'h', user: 'root', keyFile: '/k', tailscaleAuthKey: AUTH_KEY, name: 'x' })).rejects.toThrow(/homebase\.setup\.botAtScreen/)
    expect(addVps).not.toHaveBeenCalled()
  })

  it('external mode: no state, no press', async () => {
    const { h } = deps({ mode: 'external', setup: setupOf(vi.fn(async () => undefined)) })
    expect(await h[IPC.homebaseVpsSetup]()).toEqual({ request: null, installing: null })
    for (const ch of [IPC.homebaseVpsSetupConfirm, IPC.homebaseVpsSetupStart, IPC.homebaseVpsSetupCancel]) await expect(h[ch]({}), ch).rejects.toThrow(/externalRefused/)
  })
})

describe('homebase ipc', () => {
  it('external mode is read-only', async () => {
    fixtureEngineHome(home)
    const before = { ud: snapshotTree(userData), engine: snapshotTree(join(home, '.hermes')) }
    const { d, h } = deps({ mode: 'external' })
    const writes: [string, unknown[]][] = [
      [IPC.homebaseVpsHostKey, ['h']],
      [IPC.homebaseAddVps, [{ host: 'h', user: 'root', keyFile: '/k', tailscaleAuthKey: AUTH_KEY, name: 'x' }]],
      [IPC.homebaseMove, ['vps-1', false]],
      [IPC.homebaseResolveConflict, ['vps-1']],
      [IPC.homebaseResetCorrupt, [true]],
      [IPC.homebaseHandsEnable, [['coder']]],
      [IPC.homebaseHandsRevoke, []],
      [IPC.homebaseDeleteResting, []]
    ]
    for (const [ch, args] of writes) await expect(h[ch](...args), ch).rejects.toThrow(/homebase\.externalRefused/)
    expect(await h[IPC.homebaseInfo]()).toEqual({ mode: 'external', role: null, home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null })
    expect(await h[IPC.homebaseHandsStatus]()).toEqual({ remoteLogin: false, enabled: false, bots: [] })
    expect(d.move).not.toHaveBeenCalled()
    expect(d.addVps).not.toHaveBeenCalled()
    expect(d.hands.vpsPublicKey).not.toHaveBeenCalled()
    expect(d.hands.remoteLogin).not.toHaveBeenCalled()
    expect({ ud: snapshotTree(userData), engine: snapshotTree(join(home, '.hermes')) }).toEqual(before)
    expect(fs.existsSync(join(home, 'fake-ssh'))).toBe(false)
  })

  it('a Mac-only user is home with no peers, and reading creates nothing', async () => {
    const before = snapshotTree(userData)
    const { h } = deps()
    expect(await h[IPC.homebaseInfo]()).toEqual({ mode: 'builtin', role: 'home', home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null })
    expect(snapshotTree(userData)).toEqual(before)
  })

  it('info names the home and this machine', async () => {
    const s = paired()
    const { h } = deps()
    const info = await h[IPC.homebaseInfo]()
    expect(info).toMatchObject({ role: 'guest', home: VPS, self: s.peers[0], peers: s.peers })
  })

  it('move streams progress', async () => {
    paired(false)
    const { d, send, h } = deps()
    expect(await h[IPC.homebaseMove]('vps-1', false)).toBe('moved')
    const pushes = send.mock.calls.filter((c) => c[0] === IPC.homebaseMoveProgress).map((c) => c[1])
    expect(pushes).toEqual([progress('running'), progress('done')])
    expect(d.move).toHaveBeenCalledWith(VPS, false, expect.any(Function))
    expect(d.notifyMoved).toHaveBeenCalledWith(VPS)
    await expect(h[IPC.homebaseMove]('nobody', false)).rejects.toThrow(/homebase\.moveFailed/)
  })

  it('a move goes through `alone`, which can refuse it', async () => {
    paired(false)
    const { d, h } = deps({ alone: () => Promise.reject(new Error('importing')) })
    await expect(h[IPC.homebaseMove]('vps-1', false)).rejects.toThrow('importing')
    expect(d.move).not.toHaveBeenCalled()
    d.alone = (fn) => fn()
    expect(await h[IPC.homebaseMove]('vps-1', false)).toBe('moved')
  })

  it('what copies the bots to the VPS, or needs both machines in step, goes through `alone` too', async () => {
    const st = paired(false)
    writeHomeState(join(userData, 'homebase'), { ...st, schema: 2, mode: 'shared' })
    const addVps = vi.fn(async () => undefined)
    const rebuildVps = vi.fn(async () => undefined)
    const repairVps = vi.fn(async () => null)
    const refuse = { alone: () => Promise.reject(new LocalizedError('homebase.importRunning')) }
    const { d } = deps({ addVps, rebuildVps, repairVps, ...refuse })
    const refused = keptApart(d)
    const h = homebaseHandlers(refused)
    const code = (p: unknown) => Promise.resolve(p).then(() => null, (e) => decodeError(e)?.code)
    expect(await code(refused.addVps({ host: 'h', user: 'root', keyFile: 'k', name: 'VPS' }))).toBe('homebase.importRunning')
    expect(await code(h[IPC.homebaseRebuildVps](true, 'mac'))).toBe('homebase.importRunning')
    expect(await code(h[IPC.homebaseVpsRepair]({ action: 'rotateKey' }))).toBe('homebase.importRunning')
    for (const fn of [addVps, rebuildVps, repairVps]) expect(fn).not.toHaveBeenCalled()
    // A repair of the connection changes nothing of the bots.
    await h[IPC.homebaseVpsRepair]({ action: 'connection' })
    expect(repairVps).toHaveBeenCalledTimes(1)
    const free = keptApart({ ...d, alone: (fn) => fn() })
    const onStep = () => undefined
    const input = { host: 'h', user: 'root', keyFile: 'k', name: 'VPS' }
    await free.addVps(input, onStep)
    expect(addVps).toHaveBeenCalledWith(input, onStep)
    await free.rebuildVps?.('vps')
    expect(rebuildVps).toHaveBeenCalledWith('vps')
  })

  it('shared mode (spec 2026-12-12): no move; the VPS update and rebuild go through (rebuild only with a confirm)', async () => {
    const st = paired(false)
    writeHomeState(join(userData, 'homebase'), { ...st, schema: 2, mode: 'shared' })
    const updateVps = vi.fn(async () => undefined)
    const rebuildVps = vi.fn(async () => undefined)
    const { d, h } = deps({ updateVps, rebuildVps })
    await expect(h[IPC.homebaseMove]('vps-1', false)).rejects.toThrow(/homebase\.sharedNoMove/)
    expect(d.move).not.toHaveBeenCalled()
    expect(await h[IPC.homebaseInfo]()).toMatchObject({ role: 'home', homeMode: 'shared' })
    await h[IPC.homebaseUpdateVps]()
    expect(updateVps).toHaveBeenCalled()
    await expect(h[IPC.homebaseRebuildVps](false)).rejects.toThrow(/homebase\.confirmRequired/)
    expect(rebuildVps).not.toHaveBeenCalled()
    await h[IPC.homebaseRebuildVps](true)
    expect(rebuildVps).toHaveBeenCalled()
  })

  it('an old one-home state has no VPS update or rebuild', async () => {
    paired(false)
    const updateVps = vi.fn(async () => undefined)
    const { h } = deps({ updateVps, rebuildVps: updateVps })
    await expect(h[IPC.homebaseUpdateVps]()).rejects.toThrow(/sync\.notPaired/)
    await expect(h[IPC.homebaseRebuildVps](true)).rejects.toThrow(/sync\.notPaired/)
    expect(updateVps).not.toHaveBeenCalled()
  })

  it('a rolled-back move pushes nothing to the phones', async () => {
    paired(false)
    const { d, h } = deps({ move: vi.fn(async () => 'rolledBack' as const) })
    expect(await h[IPC.homebaseMove]('vps-1', false)).toBe('rolledBack')
    expect(d.notifyMoved).not.toHaveBeenCalled()
  })

  it('resolving a conflict writes a higher generation naming the winner', async () => {
    const s = paired()
    // I7: without a conflict reported by the start gate, nobody can name a home without a move.
    await expect(deps().h[IPC.homebaseResolveConflict](s.peers[0].id)).rejects.toThrow(/homebase\.noConflict/)
    expect(readHomeState(join(userData, 'homebase'))).toMatchObject({ generation: 3 })
    const { d, h } = deps({ conflict: () => true })
    await h[IPC.homebaseResolveConflict](s.peers[0].id)
    expect(readHomeState(join(userData, 'homebase'))).toMatchObject({ generation: 4, home: s.peers[0].id })
    expect(d.afterResolve).toHaveBeenCalled()
    await expect(h[IPC.homebaseResolveConflict]('stranger')).rejects.toThrow(/homebase\.moveFailed/)
  })

  it('I7: a corrupt home.json shows as such; reset needs a confirm, keeps the corrupt file and makes this Mac home', async () => {
    const s = paired()
    const dir = join(userData, 'homebase')
    fs.writeFileSync(join(dir, 'home.json'), '{corrupt')
    const { d, h } = deps({ now: () => 777 })
    const info = await h[IPC.homebaseInfo]()
    expect(info).toMatchObject({ role: 'conflict', corrupt: true, peers: s.peers })
    await expect(h[IPC.homebaseResetCorrupt](false)).rejects.toThrow(/homebase\.confirmRequired/)
    expect(fs.readFileSync(join(dir, 'home.json'), 'utf8')).toBe('{corrupt')
    await h[IPC.homebaseResetCorrupt](true)
    expect(fs.readFileSync(join(dir, 'home.corrupt-777.json'), 'utf8')).toBe('{corrupt')
    expect(readHomeState(dir)).toMatchObject({ generation: 4, home: machineId(userData), peers: s.peers })
    expect(d.afterResolve).toHaveBeenCalled()
    await expect(h[IPC.homebaseResetCorrupt](true)).rejects.toThrow(/homebase\.noConflict/)
  })

  it('hands enable adds only our marked line, revoke removes it', async () => {
    paired()
    const { d, h } = deps()
    const file = d.hands.authorizedKeysFile()
    fs.mkdirSync(join(home, 'fake-ssh'), { recursive: true })
    fs.writeFileSync(file, 'ssh-ed25519 AAAAmine me@laptop\n', { mode: 0o600 })
    await h[IPC.homebaseHandsEnable](['coder'])
    const line = handsLine({ publicKey: KEY, homeId: HOME_ID, cdpPort: 9333 })
    expect(fs.readFileSync(file, 'utf8')).toBe(`ssh-ed25519 AAAAmine me@laptop\n${line}\n`)
    expect(d.hands.setRemoteBots).toHaveBeenCalledWith(['coder'])
    expect(await h[IPC.homebaseHandsStatus]()).toEqual({ remoteLogin: true, enabled: true, bots: ['coder'] })
    await h[IPC.homebaseHandsRevoke]()
    expect(fs.readFileSync(file, 'utf8')).toBe('ssh-ed25519 AAAAmine me@laptop\n')
    expect(d.hands.setRemoteBots).toHaveBeenLastCalledWith([])
  })

  it('a key line of 0.4.0 loses its shell at app start', () => {
    paired()
    const file = deps().d.hands.authorizedKeysFile()
    fs.mkdirSync(join(home, 'fake-ssh'), { recursive: true })
    fs.writeFileSync(file, `from="100.64.0.0/10,fd7a:115c:a1e0::/48",restrict,pty,port-forwarding,permitopen="127.0.0.1:9333",permitopen="127.0.0.1:7711",permitlisten="127.0.0.1:1" ${KEY} hermesapp-hands@${HOME_ID}\n`)
    deps()
    expect(fs.readFileSync(file, 'utf8')).toBe(`${handsLine({ publicKey: KEY, homeId: HOME_ID, cdpPort: 9333 })}\n`)
  })

  it('hands enable refuses while Remote Login is off', async () => {
    paired()
    const remoteLogin = vi.fn(async () => false)
    const { d, h } = deps()
    d.hands.remoteLogin = remoteLogin
    await expect(h[IPC.homebaseHandsEnable](['coder'])).rejects.toThrow(/homebase\.remoteLoginOff/)
    expect(fs.existsSync(d.hands.authorizedKeysFile())).toBe(false)
  })

  it('hands need a VPS home', async () => {
    const { h } = deps()
    await expect(h[IPC.homebaseHandsEnable](['coder'])).rejects.toThrow(/homebase\.handsNeedVps/)
  })

  it('the auth key is never logged or stored', async () => {
    const logs: string[] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')))
    const calls: { file: string; args: string[]; stdin?: string }[] = []
    const answer = (args: string[]): string => {
      const cmd = args.join(' ')
      if (cmd.includes('os-release')) return 'ID=ubuntu\nVERSION_ID="24.04"\n'
      if (cmd.includes('uname')) return 'x86_64\n'
      if (cmd.includes('MemTotal')) return `${8 * 1024 ** 3}\n`
      if (cmd.includes('df -B1')) return `${80 * 1024 ** 3}\n`
      if (cmd.includes('SSH_CLIENT')) return '198.51.100.4 51234 22\n'
      if (cmd.includes('status --json')) return JSON.stringify({ Self: { DNSName: 'anna-home.tail1234.ts.net.' } })
      if (cmd.includes('move info')) return JSON.stringify({ id: VPS_MACHINE })
      return ''
    }
    const exec: Exec = async (file, args, o = {}) => {
      calls.push({ file, args, stdin: o.stdin })
      if (file === 'ssh-keyscan') return { code: 0, stdout: 'vps.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG\n', stderr: '' }
      // A failing step must not echo the key either.
      if (args.includes('up')) return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: answer(args), stderr: '' }
    }
    const packDir = join(home, 'pack')
    fs.mkdirSync(packDir)
    fs.writeFileSync(join(packDir, 'hermesapp-server-x64.tar.zst'), 'pack')
    const kp = generateKeyPairSync('ed25519')
    const sha = createHash('sha256').update('pack').digest('hex')
    fs.writeFileSync(join(packDir, 'hermesapp-server-x64.tar.zst.sig'), sign(null, Buffer.from(sha, 'hex'), kp.privateKey).toString('base64'))
    const publicKey = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const { h } = deps({
      addVps: (o) =>
        addVps(o, { ssh: sshTransport(exec), exec, userData, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => ({ ...MAC, id: machineId(userData) }), ownerLogin: () => 'anna@example.com', publicKey, now: () => 5 })
    })
    await h[IPC.homebaseAddVps]({ host: 'vps.example', user: 'root', keyFile: join(home, 'id_vps'), tailscaleAuthKey: AUTH_KEY, name: 'Hetzner', hostKey: fingerprintOf('AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG') })
    // Only the `tailscale up` step got the key, and only on stdin.
    const withKey = calls.filter((c) => c.stdin === AUTH_KEY)
    expect(withKey).toHaveLength(1)
    expect(withKey[0].args.join(' ')).toContain('--auth-key=file:/dev/stdin')
    for (const c of calls) expect(c.args.join(' ')).not.toContain(AUTH_KEY)
    expect(logs.join('\n')).not.toContain(AUTH_KEY)
    const files = snapshotTree(userData)
    for (const [name, text] of Object.entries(files)) expect(text, name).not.toContain(AUTH_KEY)
    const st = readHomeState(join(userData, 'homebase'))!
    expect(st.peers.map((p) => p.id)).toEqual([machineId(userData), VPS_MACHINE])
    expect(st.peers[1]).toMatchObject({ kind: 'vps', name: 'Hetzner', tailnetName: 'anna-home.tail1234.ts.net', url: 'https://anna-home.tail1234.ts.net' })
    expect(st.home).toBe(machineId(userData))
    // The firewall step gets the installer's public address (for its SSH rule) as an argument.
    const ufw = calls.find((c) => c.args.join(' ').includes('ufw allow from "$from" to any port 22'))!
    expect(ufw.args.join(' ')).toContain('198.51.100.4')
  })

  it('a failing install step reports a cleaned reason', async () => {
    const exec: Exec = async (file, args) => {
      if (file === 'ssh-keyscan') return { code: 0, stdout: 'v ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG\n', stderr: '' }
      const cmd = args.join(' ')
      if (cmd.includes('up')) return { code: 1, stdout: '', stderr: `invalid key ${AUTH_KEY}` }
      if (cmd.includes('os-release')) return { code: 0, stdout: 'ID=ubuntu\nVERSION_ID="24.04"\n', stderr: '' }
      if (cmd.includes('uname')) return { code: 0, stdout: 'x86_64', stderr: '' }
      if (cmd.includes('MemTotal') || cmd.includes('df -B1')) return { code: 0, stdout: String(100 * 1024 ** 3), stderr: '' }
      if (cmd.includes('SSH_CLIENT')) return { code: 0, stdout: '198.51.100.4 1 22', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    const packDir = join(home, 'pack')
    fs.mkdirSync(packDir)
    const err = await addVps(
      { host: 'vps.example', user: 'root', keyFile: join(home, 'id_vps'), tailscaleAuthKey: AUTH_KEY, name: 'H', hostKey: fingerprintOf('AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG') },
      { ssh: sshTransport(exec), exec, userData, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'p.tar.zst' }), selfPeer: () => ({ ...MAC, id: 'm' }), ownerLogin: () => 'o@example.com' }
    ).catch((e: Error) => e)
    expect(String(err)).toMatch(/homebase\.remoteFailed/)
    expect(String(err)).not.toContain(AUTH_KEY)
  })

  it('preflight problems stop the install before anything changes', async () => {
    const calls: string[][] = []
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args])
      if (file === 'ssh-keyscan') return { code: 0, stdout: 'v ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG\n', stderr: '' }
      const cmd = args.join(' ')
      if (cmd.includes('os-release')) return { code: 0, stdout: 'ID=ubuntu\nVERSION_ID="20.04"\n', stderr: '' }
      return { code: 0, stdout: 'x86_64', stderr: '' }
    }
    await expect(
      addVps({ host: 'vps.example', user: 'root', keyFile: '/k', tailscaleAuthKey: AUTH_KEY, name: 'H', hostKey: fingerprintOf('AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG') }, { ssh: sshTransport(exec), exec, userData, appId: 'hermesapp', pack: () => ({ dir: home, file: 'p' }), selfPeer: () => ({ ...MAC, id: 'm' }), ownerLogin: () => 'o@example.com' })
    ).rejects.toThrow(/homebase\.vps\.os/)
    expect(calls.some((c) => c.includes('useradd'))).toBe(false)
  })
})
