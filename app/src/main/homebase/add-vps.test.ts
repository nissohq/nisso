// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Exec } from '../../core/exec'
import { readHomeState } from '../../core/homebase/state'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { sharesBots } from '../../shared/homebase'
import { decodeError } from '../../shared/i18n/errors'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { VPS_BROWSER } from '../../core/vps/browser'
import { fingerprintOf, readHostKey } from './host-key'
import { addVps, ENSURE_RSYNC, HOME_PROBE, probeVps, readVpsTarget, rebuildVps, UNPACK_MEMORY, updateVps } from './add-vps'

const VPS_ID = '11111111-2222-4333-8444-555555555555'
const HOST_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIHostKey'
const FP = fingerprintOf(HOST_KEY)
const AUTH = 'tskey-auth-SECRET-123'

function signedPack(dir: string, privateKey = generateKeyPairSync('ed25519')) {
  fs.mkdirSync(dir, { recursive: true })
  const file = join(dir, 'hermesapp-server-x64.tar.zst')
  fs.writeFileSync(file, 'pack bytes')
  const sha = createHash('sha256').update('pack bytes').digest('hex')
  fs.writeFileSync(`${file}.sig`, sign(null, Buffer.from(sha, 'hex'), privateKey.privateKey).toString('base64'))
  return { sha, pem: privateKey.publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}

let seedAnswer = { bots: 2, skills: 3, memories: 4 }
let probeAnswer = '0 0'
const FREE = { p443: false, p80: false, ts443: false, p47843: false, p47805: false, p47880: false, ufw: false, publicListeners: false, passwordAuth: false, ips: '203.0.113.7' }
let edgeAnswer: Record<string, unknown> = FREE
const PIN = `${'A'.repeat(43)}=`

function fakeSsh() {
  const runs: { target: SshTarget; argv: string[]; stdin?: string }[] = []
  const t: SshTransport = {
    run: async (target, argv, stdin) => {
      runs.push({ target, argv, stdin })
      const cmd = argv.join(' ')
      const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
      if (cmd.includes('os-release')) return out('ID=debian\nVERSION_ID="12"\n')
      if (cmd.includes('uname')) return out('x86_64\n')
      if (cmd.includes('MemTotal') || cmd.includes('meminfo')) return out(String(8 * 1024 ** 3))
      if (cmd.includes('df')) return out(String(80 * 1024 ** 3))
      if (cmd.includes('SSH_CLIENT')) return out('203.0.113.7 51234 22\n')
      if (cmd.includes('tailscale status')) return out(JSON.stringify({ Self: { DNSName: 'anna-home.tail1234.ts.net.' } }))
      if (cmd.includes('"p443"')) return out(JSON.stringify(edgeAnswer))
      if (cmd.includes('devices add')) return out(JSON.stringify({ deviceId: '0123456789abcdef' }))
      if (cmd.includes('edge selfsign')) return out(JSON.stringify({ pin: PIN, notAfter: 1 }))
      if (cmd.endsWith('move info')) return out(JSON.stringify({ id: VPS_ID }))
      if (cmd.includes('n=0; if [ -d')) return out(`${probeAnswer}\n`)
      if (cmd.includes('move scratch collect-')) return out(JSON.stringify({ dir: '/home/hermesapp/brain/engine/move/collect-1' }))
      if (cmd.includes('move scratch seed-')) return out(JSON.stringify({ dir: '/home/hermesapp/brain/engine/move/seed-1' }))
      if (cmd.includes('sync seed')) return out(JSON.stringify({ counts: seedAnswer, skipped: [] }))
      if (cmd.includes('sync pair')) return out(JSON.stringify({ hub: VPS_ID }))
      return out('null')
    },
    push: async () => undefined,
    pull: async () => undefined
  }
  return { t, runs }
}

/** An update puts the pack's brain unit in place, and systemd reads it before the brain starts again. */
function expectNewBrainUnit(cmds: string[]): void {
  const at = ['install -m 0644 /home/hermesapp/units/hermesapp-brain.service /etc/systemd/system/', 'systemctl daemon-reload', 'systemctl restart hermesapp-brain'].map((part) => cmds.findIndex((c) => c.includes(part)))
  expect(at[0]).toBeGreaterThanOrEqual(0)
  expect(at[1]).toBeGreaterThan(at[0])
  expect(at[2]).toBeGreaterThan(at[1])
}

describe('addVps', () => {
  let ud: string
  beforeEach(() => {
    isolateHome()
    ud = tempUserData()
  })

  const keyscan: Exec = async (file, args) => {
    expect(file).toBe('ssh-keyscan')
    return { code: 0, stdout: `${args.at(-1)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey\n`, stderr: '' }
  }
  const self = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', kind: 'mac' as const, name: 'mac', tailnetName: 'mac.tail1234.ts.net', url: 'https://mac.tail1234.ts.net' }
  const input = { host: '203.0.113.7', user: 'root', keyFile: '/tmp/k/id_ed25519', tailscaleAuthKey: AUTH, name: 'Anna VPS', hostKey: FP }

  it('verifies the pack, tells the VPS it is a guest, then switches to the tailnet name (C1, I8a/c/f)', async () => {
    const packDir = join(ud, 'server-pack')
    const { sha, pem } = signedPack(packDir)
    const { t, runs } = fakeSsh()
    await addVps(input, { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: pem, now: () => 5 })
    const argvs = runs.map((r) => r.argv)
    // root checks the pushed file against the verified hash before tar
    const check = argvs.find((a) => a.includes(sha))!
    expect(check.join(' ')).toMatch(/sha256sum -c .*tar --zstd/)
    // the owner login reaches the brain's env file
    expect(runs.find((r) => r.argv.includes('/etc/default/hermesapp-brain'))?.stdin).toContain('HERMESAPP_OWNER_LOGIN=anna@example.com')
    // the auth key only on the tailscale up step's stdin
    expect(runs.filter((r) => r.stdin === AUTH)).toHaveLength(1)
    expect(JSON.stringify(argvs)).not.toContain(AUTH)
    // the VPS got the guest state before the Mac recorded anything
    const stateCall = runs.find((r) => r.argv[1] === 'move' && r.argv[2] === 'state')!
    const vpsState = JSON.parse(stateCall.argv[3])
    expect(vpsState).toMatchObject({ generation: 1, home: self.id })
    expect(readHomeState(join(ud, 'homebase'))).toEqual(vpsState)
    // from now on: the tailnet name, with the already checked host key
    expect(readVpsTarget(ud)).toMatchObject({ host: 'anna-home.tail1234.ts.net', peerId: VPS_ID })
    expect(fs.readFileSync(join(ud, 'homebase', 'known_hosts'), 'utf8')).toBe(`203.0.113.7 ssh-ed25519 ${HOST_KEY}\nanna-home.tail1234.ts.net ssh-ed25519 ${HOST_KEY}\n`)
    // the install ran over the public address
    expect(runs[0].target.host).toBe('203.0.113.7')
  })

  it('nothing runs on a server whose host key the owner has not confirmed; a confirmed one is remembered, another one refused', async () => {
    const { hostKey: _fp, ...bare } = input
    const { t, runs } = fakeSsh()
    const d = { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: ud, file: 'none' }), selfPeer: () => self, ownerLogin: () => 'o', publicKey: null }
    const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => decodeError(e)?.code)
    expect(await readHostKey(input.host, d)).toEqual({ fingerprint: FP, state: 'new' })
    expect(await codeOf(addVps(bare, d))).toBe('homebase.hostKeyConfirm')
    expect(await codeOf(probeVps(bare, d))).toBe('homebase.hostKeyConfirm')
    expect(await codeOf(addVps({ ...bare, hostKey: 'SHA256:other' }, d))).toBe('homebase.hostKeyChanged')
    expect(runs).toHaveLength(0)
    // Confirmed once (the install then stops at the missing pack): from now on it is known, no confirm needed.
    expect(await codeOf(addVps(input, d))).toBe('homebase.vps.noServerPack')
    expect(await readHostKey(input.host, d)).toEqual({ fingerprint: FP, state: 'known' })
    expect(await codeOf(addVps(bare, d))).toBe('homebase.vps.noServerPack')
    // Another key at the same address: refused before any command, even with the old confirmation.
    const other: typeof keyscan = async (_f, a) => ({ code: 0, stdout: `# banner\n${a.at(-1)} ssh-ed25519 AAAAotherKey\n`, stderr: '' })
    const ran = runs.length
    expect((await readHostKey(input.host, { ...d, exec: other })).state).toBe('changed')
    for (const i of [bare, input]) expect(await codeOf(addVps(i, { ...d, exec: other }))).toBe('homebase.hostKeyChanged')
    expect(runs).toHaveLength(ran)
    // The owner reinstalled it and confirms the new one: only this host's line changes.
    const file = join(ud, 'homebase', 'known_hosts')
    fs.appendFileSync(file, 'other.example ssh-ed25519 AAAAkeep\n')
    expect(await codeOf(addVps({ ...bare, hostKey: fingerprintOf('AAAAotherKey') }, { ...d, exec: other }))).toBe('homebase.vps.noServerPack')
    expect(fs.readFileSync(file, 'utf8')).toBe('other.example ssh-ed25519 AAAAkeep\n203.0.113.7 ssh-ed25519 AAAAotherKey\n')
  })

  it('no server pack shipped (the DMG does not carry one, spec 30 §1 / DMG budget): a clear error, nothing pushed', async () => {
    const { t, runs } = fakeSsh()
    let pushed = false
    t.push = async () => void (pushed = true)
    const err = await addVps(input, { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: join(ud, 'no-server-pack'), file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: null }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('homebase.vps.noServerPack')
    expect(pushed).toBe(false)
    expect(runs.some((r) => r.argv.join(' ').includes('useradd') || r.argv.join(' ').includes('tar --zstd'))).toBe(false)
  })

  it('a pack with a bad signature is never pushed or extracted', async () => {
    const packDir = join(ud, 'server-pack')
    signedPack(packDir)
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const { t, runs } = fakeSsh()
    let pushed = false
    t.push = async () => void (pushed = true)
    let err: unknown
    await addVps(input, { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: other }).catch((e) => (err = e))
    expect(decodeError(err)?.code).toBe('engine.packSignature')
    expect(pushed).toBe(false)
    expect(runs.some((r) => r.argv.join(' ').includes('tar --zstd'))).toBe(false)
    // no release key pinned yet (the default): refused as for engine packs
    await expect(addVps(input, { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: null })).rejects.toThrow(/engine\.noReleaseKey/)
    expect(readHomeState(join(ud, 'homebase'))).toBeNull()
  })

  it('the pack may come from an async resolver (the download), announced as its own step before it is pushed', async () => {
    const packDir = join(ud, 'server-pack')
    const { pem } = signedPack(packDir)
    const { t, runs } = fakeSsh()
    let runsBeforePush = -1
    t.push = async () => void (runsBeforePush = runs.length)
    const steps: string[] = []
    let resolvedFor: string | null = null
    await addVps(input, {
      ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: pem,
      pack: async (arch) => {
        resolvedFor = arch
        return { dir: packDir, file: 'hermesapp-server-x64.tar.zst' }
      },
      onStep: (k) => steps.push(k)
    })
    expect(resolvedFor).toBe('x64')
    expect(steps[0]).toBe('homebase.install.download')
    expect(steps[1]).toBe('homebase.install.check')
    // rsync (which carries the pack) is ensured right before the push, as root.
    expect(runs[runsBeforePush - 1].argv).toEqual(['sh', '-c', ENSURE_RSYNC])
  })

  it('a Hindsight home without a Linux Hindsight pack is refused before anything remote', async () => {
    const { t, runs } = fakeSsh()
    let scanned = false
    const scan: Exec = async (...a) => {
      scanned = true
      return keyscan(...a)
    }
    const err = await addVps(input, { ssh: t, exec: scan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: ud, file: 'x.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', memory: () => 'hindsight', publicKey: null }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('homebase.vps.noHindsight')
    expect(scanned).toBe(false)
    expect(runs).toHaveLength(0)
  })

  it('a Hindsight home: its own pack is checked and unpacked by root, and the VPS waits for the copy before its bots start', async () => {
    const packDir = join(ud, 'server-pack')
    const key = generateKeyPairSync('ed25519')
    const { pem } = signedPack(packDir, key)
    const memDir = join(ud, 'memory-pack')
    signedPack(memDir, key)
    const { t, runs } = fakeSsh()
    const pushed: string[] = []
    t.push = async (_t, local, remote) => void pushed.push(`${local}>${remote}`)
    const steps: string[] = []
    const d = { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), memoryPack: async () => ({ dir: memDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', memory: () => 'hindsight' as const, publicKey: pem, onStep: (k: string) => void steps.push(k) }
    await addVps(input, d)
    expect(steps).toContain('homebase.install.memoryPack')
    expect(steps).toContain('homebase.install.browser')
    expect(runs.some((r) => r.argv.includes('/opt/hermesapp-browser') && r.argv.includes(VPS_BROWSER.x64.sha256))).toBe(true)
    expect(pushed.some((p) => p === `${memDir}>/var/tmp/hermesapp-memory-pack`)).toBe(true)
    const cmds = runs.map((r) => r.argv.join(' '))
    const at = (part: string) => cmds.findIndex((c) => c.includes(part))
    expect(at('tar -xJ')).toBeGreaterThan(0)
    expect(cmds[at('tar -xJ')]).toContain('/home/hermesapp/memory-pack')
    expect(at('memory expect-copy')).toBeGreaterThan(at('tar -xJ'))
    // The update brings it again only when it changed, and reloads the unit before the restart.
    const up = fakeSsh()
    const run = up.t.run
    up.t.run = async (...a) => {
      const r = await run(...a)
      return a[1].join(' ').includes('.sha256" 2>') ? { ...r, stdout: `${createHash('sha256').update('pack bytes').digest('hex')}\n` } : r
    }
    await updateVps({ ...d, ssh: up.t })
    const after = up.runs.map((r) => r.argv.join(' '))
    expect(after.some((c) => c.includes('tar -xJ'))).toBe(false)
    expect(after.findIndex((c) => c.includes('restart hermesapp-hindsight'))).toBeGreaterThan(after.findIndex((c) => c.includes('daemon-reload')))
  })

  it('the memory unpack swaps the new pack in whole, and keeps the old one when the file is not the checked one', () => {
    const box = fs.mkdtempSync(join(os.tmpdir(), 'nisso-mempack-'))
    fs.mkdirSync(join(box, 'src'))
    fs.writeFileSync(join(box, 'src', 'pack.json'), 'v2')
    const file = join(box, 'p.tar.xz')
    execFileSync('tar', ['-cJf', file, '-C', join(box, 'src'), '.'])
    const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    const dest = join(box, 'memory-pack')
    fs.mkdirSync(dest)
    fs.writeFileSync(join(dest, 'pack.json'), 'v1')
    // No root here: the owner changes and the folder for root's copy are the only things replaced.
    const script = UNPACK_MEMORY.replace('/var/tmp/pack.XXXXXX', `${box}/pack.XXXXXX`).replace(' -o root -g root', '').replace(/chown -R [^;]+;/, '').replace(/sha256sum -c --status -/, 'shasum -a 256 -c --status -')
    expect(() => execFileSync('sh', ['-c', script, 'sh', 'f'.repeat(64), file, dest, 'x'], { stdio: 'ignore' })).toThrow()
    expect(fs.readFileSync(join(dest, 'pack.json'), 'utf8')).toBe('v1')
    execFileSync('sh', ['-c', script, 'sh', sha, file, dest, 'x'])
    expect(fs.readFileSync(join(dest, 'pack.json'), 'utf8')).toBe('v2')
    expect(fs.readFileSync(join(dest, '.sha256'), 'utf8').trim()).toBe(sha)
    expect(fs.readdirSync(box).sort()).toEqual(['memory-pack', 'p.tar.xz', 'src'])
    fs.rmSync(box, { recursive: true, force: true })
  })

  describe('shared mode (spec 2026-12-12 §13.1)', () => {
    const box = { seal: (p: string) => Buffer.from(`sealed:${p}`), open: (b: Buffer) => b.toString().replace(/^sealed:/, '') }
    const manifest = { version: 1, createdAt: 1, gateways: [], bots: [
      { name: 'default', files: [{ rel: 'skills/a/SKILL.md', sha256: 'x', size: 1 }, { rel: 'skills/b/SKILL.md', sha256: 'x', size: 1 }], skipped: [], memories: 3 },
      { name: 'finder', files: [{ rel: 'skills/c/SKILL.md', sha256: 'x', size: 1 }], skipped: [], memories: 1 }
    ] }

    it('pairs over stdin, seeds the bots, writes shared mode on both and starts the VPS', async () => {
      seedAnswer = { bots: 2, skills: 3, memories: 4 }
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t, runs } = fakeSsh()
      const pushes: [string, string][] = []
      t.push = async (_t, a, b) => void pushes.push([a, b])
      let seededInto = ''
      await addVps(input, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self,
        ownerLogin: () => 'anna@example.com', publicKey: pem, now: () => 5,
        shared: { box, seed: async (out) => { seededInto = out; fs.mkdirSync(out, { recursive: true }); return manifest } }
      })
      const pair = runs.find((r) => r.argv.join(' ').endsWith('sync pair'))!
      const secret = JSON.parse(pair.stdin!) as { macId: string; token: string; key: string }
      expect(secret.macId).toBe(self.id)
      expect(JSON.stringify(runs.map((r) => r.argv))).not.toContain(secret.token)
      // the seed dir went to a staging dir, then root handed it to hermesapp, then the brain laid it down
      expect(pushes.at(-1)).toEqual([seededInto, '/var/tmp/hermesapp-seed'])
      expect(runs.some((r) => r.argv.join(' ').includes('chown -R hermesapp:hermesapp'))).toBe(true)
      expect(runs.find((r) => r.argv.join(' ').includes('sync seed'))?.argv.at(-1)).toBe('/home/hermesapp/brain/engine/move/seed-1')
      expect(fs.existsSync(seededInto)).toBe(false)
      const st = readHomeState(join(ud, 'homebase'))!
      expect(st.mode).toBe('shared')
      const vpsState = JSON.parse(runs.find((r) => r.argv[1] === 'move' && r.argv[2] === 'state')!.argv[3])
      expect(vpsState.mode).toBe('shared')
      // the VPS starts after it learned its state
      const order = runs.map((r) => r.argv.join(' '))
      expect(order.findIndex((c) => c.includes('restart hermesapp-brain'))).toBeGreaterThan(order.findIndex((c) => c.includes('move state')))
      const { readClientPair } = await import('../../core/sync/pair')
      expect(readClientPair(ud, box)).toMatchObject({ token: secret.token, hubId: VPS_ID, hubUrl: 'https://anna-home.tail1234.ts.net' })
    })

    describe('from scratch', () => {
      const add = async (o: { shares?: boolean; has?: string } = {}) => {
        const packDir = join(ud, 'server-pack')
        const { pem } = signedPack(packDir)
        const { t, runs } = fakeSsh()
        const plain = t.run
        t.run = async (target, argv, stdin, opts) => {
          const r = await plain(target, argv, stdin, opts)
          return argv.join(' ').includes('/sync/pair.json') ? { code: 0, stdout: o.shares ? 'yes\n' : '', stderr: '' } : r
        }
        probeAnswer = o.has ?? '0 0'
        const seed = vi.fn(async () => manifest)
        const d = {
          ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self,
          ownerLogin: () => 'anna@example.com', publicKey: pem, now: () => 5, shared: { box, seed }, owner: () => ({ owner: 'Anna', language: 'hu' })
        }
        const err = await addVps({ ...input, fresh: true }, d).then(() => null, (e) => e)
        probeAnswer = '0 0'
        return { err, runs, seed, d, lines: runs.map((r) => r.argv.join(' ')) }
      }

      it('no pairing and no copy: the VPS only gets the owner and the language; both sides record that it is apart', async () => {
        const { err, runs, seed, lines } = await add()
        expect(err).toBeNull()
        expect(seed).not.toHaveBeenCalled()
        for (const no of ['sync pair', 'sync seed', 'expect-copy']) expect(lines.some((l) => l.includes(no)), no).toBe(false)
        const init = runs.findIndex((r) => r.argv.join(' ').endsWith('own init'))
        expect(JSON.parse(runs[init].stdin!)).toEqual({ owner: 'Anna', language: 'hu', memory: 'nisso' })
        expect(init).toBeLessThan(lines.findIndex((l) => l.includes('restart hermesapp-brain')))
        const st = readHomeState(join(ud, 'homebase'))!
        expect(st).toMatchObject({ mode: 'shared', separate: { memory: 'nisso' } })
        expect(JSON.parse(runs.find((r) => r.argv[1] === 'move' && r.argv[2] === 'state')!.argv[3]).separate).toEqual({ memory: 'nisso' })
        expect(sharesBots(st)).toBe(false)
      })

      it('the rebuild, which copies this Mac over it, is refused before anything runs there', async () => {
        const { d, runs } = await add()
        const before = runs.length
        const err = await rebuildVps(d as never).catch((e) => e)
        expect(decodeError(err)?.code).toBe('homebase.ownVpsApart')
        expect(runs.length).toBe(before)
      })

      it('a server that shares its bots with a Mac is refused, with nothing changed', async () => {
        const { err, lines } = await add({ shares: true })
        expect(decodeError(err)?.code).toBe('homebase.ownVpsPaired')
        expect(lines.some((l) => l.includes('own init') || l.includes('move state'))).toBe(false)
        expect(readHomeState(join(ud, 'homebase'))).toBeNull()
      })
    })

    it('counts that do not match stop the add before anything is recorded here', async () => {
      seedAnswer = { bots: 2, skills: 2, memories: 4 }
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t, runs } = fakeSsh()
      const err = await addVps(input, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self,
        ownerLogin: () => 'anna@example.com', publicKey: pem, shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) }
      }).catch((e) => e)
      expect(decodeError(err)).toMatchObject({ code: 'homebase.seedMismatch', params: { mac: '2/3/4', vps: '2/2/4' } })
      expect(readHomeState(join(ud, 'homebase'))).toBeNull()
      expect(runs.some((r) => r.argv[1] === 'move' && r.argv[2] === 'state')).toBe(false)
    })
  })

  describe('over public https (spec https pairing §8.1)', () => {
    const box = { seal: (p: string) => Buffer.from(`sealed:${p}`), open: (b: Buffer) => b.toString().replace(/^sealed:/, '') }
    const manifest = { version: 1, createdAt: 1, gateways: [], bots: [{ name: 'default', files: [], skipped: [], memories: 0 }] }
    const httpsSelf = { id: self.id, kind: 'mac' as const, name: 'mac', transport: 'https' as const, url: '', address: null }
    const httpsInput = { host: '203.0.113.7', user: 'root', keyFile: '/tmp/k/id', name: 'Anna VPS', hostKey: FP }
    const add = async (o: { ping?: 'ok' | 'unreachable' | 'noCert' | 'wrongId'; input?: Partial<typeof httpsInput & { domain: string }>; resolve4?: (h: string) => Promise<string[]> } = {}) => {
      seedAnswer = { bots: 1, skills: 0, memories: 0 }
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t, runs } = fakeSsh()
      const pings: unknown[] = []
      const err = await addVps({ ...httpsInput, ...o.input }, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), publicKey: pem,
        selfPeer: (tr) => (expect(tr).toBe('https'), httpsSelf),
        ownerLogin: () => { throw new Error('no Tailscale here') },
        resolve4: o.resolve4 ?? (async () => ['203.0.113.7']),
        waitPing: async (origin, x) => (pings.push([origin, x]), o.ping ?? 'ok'),
        shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) }
      }).then(() => null, (e) => e)
      return { runs, pings, err, cmds: runs.map((r) => r.argv.join(' ')), packDir, pem }
    }
    const pairOf = async () => (await import('../../core/sync/pair')).readClientPair(ud, box)
    const addedThenLost = async () => {
      await add()
      fs.rmSync(join(ud, 'sync', 'pair.bin'))
      return fakeSsh()
    }

    it('needs no Tailscale: pairs this Mac over SSH, checks the address, keeps the public host for SSH', async () => {
      edgeAnswer = FREE
      const { runs, pings, err, cmds } = await add()
      expect(err).toBeNull()
      // `tailscale` may only appear in the probe and the stripped header names, never as a command we run.
      expect(cmds.some((c) => /^(sudo -n )?tailscale|tailscale up|apt-get install.*tailscale/.test(c))).toBe(false)
      const dev = runs.find((r) => r.argv.join(' ').endsWith('devices add'))!
      const body = JSON.parse(dev.stdin!) as Record<string, string>
      expect(body).toMatchObject({ kind: 'mac', machineId: self.id, alg: 'ed25519' })
      const p = (await pairOf())!
      expect(p).toMatchObject({ hubUrl: 'https://203.0.113.7', hubId: VPS_ID, deviceId: '0123456789abcdef' })
      // The private key stays here: in no argv, no stdin, no plain file.
      const sent = JSON.stringify(runs.map((r) => [r.argv, r.stdin]))
      expect(p.deviceKey!.length).toBeGreaterThan(40)
      expect(sent).not.toContain(p.deviceKey!)
      expect(pings).toEqual([['https://203.0.113.7', { expectId: VPS_ID, pin: null }]])
      expect(readVpsTarget(ud)).toMatchObject({ host: '203.0.113.7' })
      expect(fs.readFileSync(join(ud, 'homebase', 'known_hosts'), 'utf8')).toContain('203.0.113.7 ssh-ed25519')
      expect(readHomeState(join(ud, 'homebase'))!.peers).toEqual([httpsSelf, { id: VPS_ID, kind: 'vps', name: 'Anna VPS', transport: 'https', url: 'https://203.0.113.7', address: { kind: 'ip', host: '203.0.113.7', port: 443 } }])
      expect(JSON.parse(runs.find((r) => r.argv[1] === 'move' && r.argv[2] === 'state')!.argv[3]).schema).toBe(3)
    })

    it('443 taken: 47843; both taken: the pinned self-signed way', async () => {
      edgeAnswer = { ...FREE, p443: true }
      expect((await add()).pings).toEqual([['https://203.0.113.7:47843', { expectId: VPS_ID, pin: null }]])
      edgeAnswer = { ...FREE, p443: true, p80: true }
      const r = await add()
      expect(r.pings).toEqual([['https://203.0.113.7:47843', { expectId: VPS_ID, pin: PIN }]])
      expect((await pairOf())!.pin).toBe(PIN)
      expect(readHomeState(join(ud, 'homebase'))!.peers.at(-1)!.address).toEqual({ kind: 'ip', host: '203.0.113.7', port: 47843, pin: PIN })
      edgeAnswer = FREE
    })

    it('our own port taken: refused before anything changes', async () => {
      edgeAnswer = { ...FREE, p47805: true }
      const { err, cmds } = await add()
      edgeAnswer = FREE
      expect(decodeError(err)?.code).toBe('homebase.edge.port47805')
      expect(cmds.some((c) => c.includes('useradd'))).toBe(false)
    })

    it('an own domain must point at the server', async () => {
      const bad = await add({ input: { domain: 'nisso.example.com' }, resolve4: async () => ['198.51.100.1'] })
      expect(decodeError(bad.err)?.code).toBe('homebase.edge.domainMismatch')
      const ok = await add({ input: { domain: 'Nisso.Example.com' } })
      expect(ok.err).toBeNull()
      expect((await pairOf())!.hubUrl).toBe('https://nisso.example.com')
      expect(readVpsTarget(ud)!.host).toBe('203.0.113.7')
    })

    it('another server at the address records nothing; an address that does not answer yet is recorded and named', async () => {
      expect(decodeError((await add({ ping: 'wrongId' })).err)?.code).toBe('homebase.edge.wrongServer')
      expect(readHomeState(join(ud, 'homebase'))).toBeNull()
      expect(decodeError((await add({ ping: 'unreachable' })).err)).toMatchObject({ code: 'homebase.edge.unreachable', params: { port: '443' } })
      expect(readHomeState(join(ud, 'homebase'))!.peers).toHaveLength(2)
      expect(decodeError((await add({ ping: 'noCert' })).err)?.code).toBe('homebase.edge.noCertYet')
    })

    it('an update keeps the address, env and firewall, and restarts the edge; a rebuild keeps the device key', async () => {
      const { packDir, pem } = await add()
      const before = (await pairOf())!
      const { t, runs } = fakeSsh()
      await updateVps({ ssh: t, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), ownerLogin: () => { throw new Error('no Tailscale') }, publicKey: pem })
      const cmds = runs.map((r) => r.argv.join(' '))
      expect(cmds.some((c) => /etc\/default\/hermesapp-brain|ufw|caddyfile/.test(c))).toBe(false)
      expect(cmds.at(-1)).toContain('restart hermesapp-edge')
      expectNewBrainUnit(cmds)
      await rebuildVps({ ssh: t, userData: ud, appId: 'hermesapp', selfId: self.id, shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) } })
      const after = (await pairOf())!
      expect(after.token).not.toBe(before.token)
      expect([after.deviceId, after.deviceKey]).toEqual([before.deviceId, before.deviceKey])
    })

    it('a rebuild gives this Mac a new device key when its pairing file is lost', async () => {
      const { t, runs } = await addedThenLost()
      await rebuildVps({ ssh: t, userData: ud, appId: 'hermesapp', selfId: self.id, selfName: 'Mac', shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) } })
      expect(runs.some((r) => r.argv.join(' ').includes('devices add'))).toBe(true)
      const pair = (await pairOf())!
      expect(pair.deviceId).toMatch(/^[0-9a-f]{16}$/)
      expect(pair.deviceKey).toBeTruthy()
    })

    it('a Keychain that refuses stops the rebuild before the VPS is touched', async () => {
      const { t, runs } = await addedThenLost()
      const shut = { ...box, seal: () => { throw new Error('Keychain') } }
      await expect(rebuildVps({ ssh: t, userData: ud, appId: 'hermesapp', selfId: self.id, shared: { box: shut, seed: async () => manifest } })).rejects.toThrow('Keychain')
      expect(runs).toHaveLength(0)
    })

    it('the check alone changes nothing on the server', async () => {
      edgeAnswer = { ...FREE, p443: true, passwordAuth: true }
      const { t, runs } = fakeSsh()
      expect(await probeVps(httpsInput, { ssh: t, exec: keyscan, userData: ud })).toEqual({ note: 'taken443', port: 47843, uses80: true, nat: false, passwordAuth: true, host: '203.0.113.7' })
      edgeAnswer = FREE
      expect(runs).toHaveLength(1)
    })
  })

  describe('the shared-mode repairs', () => {
    const box = { seal: (p: string) => Buffer.from(`sealed:${p}`), open: (b: Buffer) => b.toString().replace(/^sealed:/, '') }
    const manifest = { version: 1, createdAt: 1, gateways: [], bots: [{ name: 'default', files: [], skipped: [], memories: 0 }] }
    const added = async () => {
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t } = fakeSsh()
      seedAnswer = { bots: 1, skills: 0, memories: 0 }
      await addVps(input, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self,
        ownerLogin: () => 'anna@example.com', publicKey: pem, shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) }
      })
      return { packDir, pem }
    }

    it('update: the verified pack is pushed, extracted and installed as at install time, then the VPS restarts; its data is not touched', async () => {
      const { packDir, pem } = await added()
      const { t, runs } = fakeSsh()
      const pushed: string[] = []
      t.push = async (target, local, remote) => void pushed.push(`${target.host}:${remote}`)
      await updateVps({ ssh: t, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), ownerLogin: () => 'anna@example.com', publicKey: pem })
      expect(pushed).toHaveLength(1)
      expect(pushed[0].startsWith('anna-home.tail1234.ts.net:')).toBe(true)
      const cmds = runs.map((r) => r.argv.join(' '))
      expect(cmds.some((c) => c.includes('tar --zstd'))).toBe(true)
      expect(cmds.some((c) => c.includes('useradd') || c.includes('tailscale up') || c.includes('ufw'))).toBe(false)
      expect(cmds.at(-1)).toContain('systemctl restart hermesapp-brain')
      expect(cmds.at(-2)).toContain('systemctl restart hermesapp-engine hermesapp-gateway')
      expectNewBrainUnit(cmds)
      // a pack with a bad signature never leaves this Mac
      const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
      await expect(updateVps({ ssh: t, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), ownerLogin: () => 'anna@example.com', publicKey: other })).rejects.toThrow(/engine\.packSignature/)
      expect(pushed).toHaveLength(1)
    })

    it('rebuild: a new pairing and a new seed over the tailnet; the state is the same shared one', async () => {
      await added()
      const { readClientPair } = await import('../../core/sync/pair')
      const before = readClientPair(ud, box)!
      const { t, runs } = fakeSsh()
      const steps: string[] = []
      await rebuildVps({ ssh: t, userData: ud, appId: 'hermesapp', selfId: self.id, onStep: (k) => steps.push(k), shared: { box, seed: async (out) => (fs.mkdirSync(out, { recursive: true }), manifest) } })
      const after = readClientPair(ud, box)!
      expect(after.token).not.toBe(before.token)
      expect(JSON.parse(runs.find((r) => r.argv.join(' ').endsWith('sync pair'))!.stdin!).token).toBe(after.token)
      expect(steps).toEqual(['homebase.install.seed'])
      expect(runs.every((r) => r.target.host === 'anna-home.tail1234.ts.net')).toBe(true)
      expect(JSON.parse(runs.find((r) => r.argv[1] === 'move' && r.argv[2] === 'state')!.argv[3]).mode).toBe('shared')
    })

    it('rebuild refuses an old one-home state', async () => {
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t } = fakeSsh()
      await addVps(input, { ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self, ownerLogin: () => 'anna@example.com', publicKey: pem })
      await expect(rebuildVps({ ssh: t, userData: ud, appId: 'hermesapp', selfId: self.id, shared: { box, seed: async () => manifest } })).rejects.toThrow(/homebase\.sshTarget/)
    })
  })

  describe('a VPS that already holds bots (spec 2026-12-12 §13.1 reinstall)', () => {
    const box = { seal: (p: string) => Buffer.from(`sealed:${p}`), open: (b: Buffer) => b.toString().replace(/^sealed:/, '') }
    const manifest = { version: 1, createdAt: 1, gateways: [{ profile: 'finder', platform: 'telegram' }], bots: [] }

    it('the probe counts own bots and a main bot with a soul; a fresh home is "0 0"', () => {
      const h = fs.mkdtempSync(join(os.tmpdir(), 'probe-'))
      const run = () => execFileSync('sh', ['-c', HOME_PROBE.replace('/home/hermesapp/brain/engine/home', h)]).toString().trim()
      expect(run()).toBe('0 0')
      fs.mkdirSync(join(h, 'profiles', 'default'), { recursive: true })
      expect(run()).toBe('0 0')
      fs.mkdirSync(join(h, 'profiles', 'finder'))
      fs.writeFileSync(join(h, 'SOUL.md'), 'x')
      expect(run()).toBe('1 1')
      fs.rmSync(h, { recursive: true, force: true })
    })

    it('without an answer the add stops before anything changes on the VPS', async () => {
      probeAnswer = '2 1'
      const { t, runs } = fakeSsh()
      const err = await addVps(input, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: ud, file: 'x.tar.zst' }), selfPeer: () => self,
        ownerLogin: () => 'anna@example.com', publicKey: null, shared: { box, seed: async () => manifest }
      }).catch((e) => e)
      probeAnswer = '0 0'
      expect(decodeError(err)).toMatchObject({ code: 'homebase.vpsHasBots', params: { count: '3' } })
      expect(runs.some((r) => r.argv.join(' ').includes('useradd') || r.argv.join(' ').includes('tar --zstd'))).toBe(false)
      expect(readHomeState(join(ud, 'homebase'))).toBeNull()
    })

    it('keeping the VPS bots: they come to this Mac, and only the messaging bots this Mac runs go to the VPS', async () => {
      probeAnswer = '2 1'
      seedAnswer = { bots: 0, skills: 0, memories: 0 }
      const packDir = join(ud, 'server-pack')
      const { pem } = signedPack(packDir)
      const { t, runs } = fakeSsh()
      t.pull = async (_t, remote, local) => {
        expect(remote).toBe('/var/tmp/hermesapp-seed')
        fs.mkdirSync(local, { recursive: true })
        fs.writeFileSync(join(local, 'seed.json'), JSON.stringify({ version: 1, createdAt: 1, gateways: [], bots: [{ name: 'default', files: [], skipped: [], memories: 5 }] }))
      }
      const applied: string[] = []
      const opts: unknown[] = []
      await addVps({ ...input, keep: 'vps' }, {
        ssh: t, exec: keyscan, userData: ud, appId: 'hermesapp', pack: () => ({ dir: packDir, file: 'hermesapp-server-x64.tar.zst' }), selfPeer: () => self,
        ownerLogin: () => 'anna@example.com', publicKey: pem,
        shared: {
          box,
          seed: async (out, o) => (opts.push(o), fs.mkdirSync(out, { recursive: true }), manifest),
          applyHere: async (dir) => (applied.push(dir), { bots: 1, skills: 0, memories: 5 })
        }
      })
      probeAnswer = '0 0'
      expect(applied).toHaveLength(1)
      expect(fs.existsSync(applied[0])).toBe(false)
      expect(opts).toEqual([{ botsToo: false }])
      const cmds = runs.map((r) => r.argv.join(' '))
      expect(cmds.findIndex((c) => c.includes('sync collect'))).toBeLessThan(cmds.findIndex((c) => c.includes('sync seed')))
      expect(readHomeState(join(ud, 'homebase'))?.mode).toBe('shared')
    })
  })
})
