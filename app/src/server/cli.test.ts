// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeHomeState } from '../core/homebase/state'
import { main } from './cli'
import { builtinLayout } from '../main/engine/paths'
import { nodeExec } from '../core/exec'
import { machineId } from '../core/homebase/machine-id'
import { localSide } from '../core/move/local-side'
import { fakeBuiltinEngine, fakeCounters, fakePg, seedUserData } from '../core/move/test-support'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function data(): string {
  const d = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'server-cli-')))
  dirs.push(d)
  return d
}
function io(env: NodeJS.ProcessEnv) {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { stdout: (s: string) => void out.push(s), stderr: (s: string) => void err.push(s), env } }
}

describe('server cli', () => {
  it('homebase show prints the state as JSON', async () => {
    const d = data()
    const a = io({ HERMESAPP_DATA: d })
    expect(await main(['homebase', 'show'], a.io)).toBe(0)
    expect(JSON.parse(a.out.join(''))).toBeNull()
    expect(fs.readdirSync(d)).toEqual([]) // showing writes nothing

    const state = { homeId: 'h-1', generation: 3, home: 'vps-1', since: 5, peers: [] }
    writeHomeState(join(d, 'homebase'), state)
    const b = io({ HERMESAPP_DATA: d })
    expect(await main(['homebase', 'show'], b.io)).toBe(0)
    expect(JSON.parse(b.out.join(''))).toEqual(state)
  })

  it('C2: homebase is-home exits 0 only for the committed home (the units\' ExecCondition), and writes nothing', async () => {
    const d = data()
    const a = io({ HERMESAPP_DATA: d })
    expect(await main(['homebase', 'is-home'], a.io)).toBe(1) // a fresh VPS is not the home
    expect(fs.readdirSync(d)).toEqual([])
    const self = machineId(d)
    writeHomeState(join(d, 'homebase'), { homeId: 'h-1', generation: 3, home: self, since: 5, peers: [] })
    expect(await main(['homebase', 'is-home'], io({ HERMESAPP_DATA: d }).io)).toBe(0)
    writeHomeState(join(d, 'homebase'), { homeId: 'h-1', generation: 4, home: 'mac', since: 5, peers: [] })
    expect(await main(['homebase', 'is-home'], io({ HERMESAPP_DATA: d }).io)).toBe(1)
  })

  it('unknown command exits 1 with usage on stderr', async () => {
    const a = io({ HERMESAPP_DATA: data() })
    expect(await main(['frobnicate'], a.io)).toBe(1)
    expect(a.out).toEqual([])
    expect(a.err.join('')).toMatch(/usage/i)
  })

  it('refuses to run without a data dir', async () => {
    const a = io({})
    expect(await main(['homebase', 'show'], a.io)).toBe(1)
    expect(a.err.join('')).toMatch(/HERMESAPP_DATA/)
  })

  describe('move', () => {
    const noop = { stopTimers: () => undefined, startTimers: () => undefined, setReadOnly: () => undefined }
    const deps = {
      side: (dataDir: string) =>
        localSide({
          engine: fakeBuiltinEngine(dataDir),
          userData: dataDir,
          brain: noop,
          pg: fakePg(builtinLayout(dataDir)),
          pgConn: () => ({ port: 5544, db: 'hindsight' }),
          tar: nodeExec(),
          counters: fakeCounters(dataDir),
          probes: { chat: async () => true, hindsight: async () => true }
        })
    }

    it('cli move info prints JSON', async () => {
      const d = data()
      seedUserData(d)
      const a = io({ HERMESAPP_DATA: d })
      expect(await main(['move', 'info'], a.io, deps)).toBe(0)
      expect(JSON.parse(a.out.join(''))).toMatchObject({ id: machineId(d), packId: 'core-1.0.0', role: 'home', empty: false, state: null })
    })

    it('every step maps to the local side and prints JSON', async () => {
      const d = data()
      seedUserData(d)
      const run = async (...argv: string[]) => {
        const a = io({ HERMESAPP_DATA: d })
        const code = await main(['move', ...argv], a.io, deps)
        return { code, out: a.out.join('') ? JSON.parse(a.out.join('')) : undefined, err: a.err.join('') }
      }
      const dir = (await run('scratch', 'move-1')).out.dir
      expect(dir).toBe(join(builtinLayout(d).root, 'move', 'move-1'))
      expect((await run('pause', '1000')).code).toBe(0)
      const m = (await run('backup', dir)).out
      expect(m.files.map((f: { name: string }) => f.name)).toEqual(['brain.tar', 'hermes.zip', 'hindsight.dump'])
      expect((await run('verify-files', dir)).out).toEqual([])
      expect((await run('undo-restore', dir)).code).toBe(0) // nothing restored here: a no-op
      expect((await run('resume')).code).toBe(0)
      expect((await run('trial')).out).toMatchObject({ skills: 3 })
      expect((await run('stop-trial')).code).toBe(0)
      const st = { homeId: 'h', generation: 1, home: 'vps', since: 1, peers: [] }
      expect((await run('pending', JSON.stringify(st))).code).toBe(0)
      expect((await run('discard')).code).toBe(0)
      expect((await run('pending', JSON.stringify(st))).code).toBe(0)
      expect((await run('commit')).out).toEqual(st)
      expect((await run('state', JSON.stringify({ ...st, generation: 2 }))).code).toBe(0)
      expect((await run('go-guest')).code).toBe(0)
      expect((await run('rest', '123')).out).toEqual({ path: `${builtinLayout(d).home}.resting-123` })
      expect((await run('go-live')).code).toBe(0)
    })

    it('a failing step exits 1 with the encoded localized error on stderr', async () => {
      const d = data()
      seedUserData(d)
      const a = io({ HERMESAPP_DATA: d })
      expect(await main(['move', 'rest', '1'], a.io, deps)).toBe(1)
      expect(a.err.join('')).toContain('⟦homebase.restNotVerified⟧')
      const b = io({ HERMESAPP_DATA: d })
      expect(await main(['move', 'frob'], b.io, deps)).toBe(1)
      expect(b.err.join('')).toMatch(/usage/i)
      const c = io({ HERMESAPP_DATA: d })
      expect(await main(['move', 'pending', '{"bad":1}'], c.io, deps)).toBe(1)
    })
  })

  describe('hands', () => {
    const SECRET = `/cdp/${'b'.repeat(64)}`
    const enableArg = (bots: string[]) =>
      JSON.stringify({ bots, macHost: 'mac.tail.ts.net', macUser: 'anna', localCdpPort: 19222, cdpSecretPath: SECRET, forwards: [{ local: 19222, remote: 9333 }, { local: 17711, remote: 7711 }] })
    const run = async (d: string, argv: string[], platform: NodeJS.Platform = 'linux') => {
      const a = io({ HERMESAPP_DATA: d, HERMESAPP_HANDS_KEY: '/home/hermesapp/.ssh/hands' })
      const code = await main(['hands', ...argv], a.io, { platform })
      return { code, out: a.out.join('') ? JSON.parse(a.out.join('')) : undefined, err: a.err.join('') }
    }

    it('enable patches the chosen profiles, status lists them, disable removes them', async () => {
      const d = data()
      const home = builtinLayout(d).home
      fs.mkdirSync(join(home, 'profiles', 'coder'), { recursive: true })
      fs.mkdirSync(join(home, 'profiles', 'researcher'), { recursive: true })
      fs.writeFileSync(join(home, 'profiles', 'coder', 'config.yaml'), 'model:\n  default: x # keep\n')
      const on = await run(d, ['enable', enableArg(['coder'])])
      expect(on.code).toBe(0)
      expect(on.out.bots).toEqual(['coder'])
      expect(on.out.unit).toContain('-L 127.0.0.1:19222:127.0.0.1:9333')
      const cfg = fs.readFileSync(join(home, 'profiles', 'coder', 'config.yaml'), 'utf8')
      expect(cfg).toContain('# keep')
      expect(cfg).toContain(SECRET)
      expect(cfg).not.toContain('ssh')
      expect(fs.existsSync(join(home, 'profiles', 'researcher', 'config.yaml'))).toBe(false)
      expect(JSON.stringify(JSON.parse(fs.readFileSync(join(d, 'hands.json'), 'utf8')))).not.toContain('b'.repeat(64))
      expect((await run(d, ['status'])).out).toMatchObject({ bots: ['coder'], config: { macHost: 'mac.tail.ts.net' } })
      const off = await run(d, ['disable'])
      expect(off.out).toEqual({ bots: ['coder'] })
      expect(fs.readFileSync(join(home, 'profiles', 'coder', 'config.yaml'), 'utf8')).toBe('model:\n  default: x # keep\n')
      expect((await run(d, ['status'])).out).toEqual({ bots: [], config: null })
    })

    it('hands never run on the Mac', async () => {
      const d = data()
      fs.mkdirSync(join(builtinLayout(d).home, 'profiles', 'coder'), { recursive: true })
      const r = await run(d, ['enable', enableArg(['coder'])], 'darwin')
      expect(r.code).toBe(1)
      expect(r.err).toContain('⟦homebase.protectedHome⟧')
    })

    it('an unknown profile or op fails', async () => {
      const d = data()
      expect((await run(d, ['enable', enableArg(['missing'])])).code).toBe(1)
      expect((await run(d, ['frob'])).code).toBe(1)
    })
  })

  it('hands set makes exactly the listed bots hands bots, each with its own relay path', async () => {
    const d = data()
    const home = builtinLayout(d).home
    for (const b of ['coder', 'researcher']) fs.mkdirSync(join(home, 'profiles', b), { recursive: true })
    const run = async (arg: object) => {
      const a = io({ HERMESAPP_DATA: d })
      const code = await main(['hands', 'set', JSON.stringify(arg)], a.io, { platform: 'linux' })
      return { code, out: a.out.join('') ? JSON.parse(a.out.join('')) : undefined, err: a.err.join('') }
    }
    const base = { macHost: 'mac.tail.ts.net', macUser: 'anna', localCdpPort: 9137, forwards: [{ local: 9137, remote: 9137 }] }
    const p1 = `/cdp/${'1'.repeat(64)}`
    const p2 = `/cdp/${'2'.repeat(64)}`
    const r = await run({ ...base, bots: ['coder', 'researcher'], cdpSecretPaths: { coder: p1, researcher: p2 } })
    expect(r.code).toBe(0)
    expect(r.out.bots).toEqual(['coder', 'researcher'])
    expect(fs.readFileSync(join(home, 'profiles', 'researcher', 'config.yaml'), 'utf8')).toContain(p2)
    const r2 = await run({ ...base, bots: ['researcher'], cdpSecretPaths: { researcher: p2 } })
    expect(r2.out.bots).toEqual(['researcher'])
    expect(fs.readFileSync(join(home, 'profiles', 'coder', 'config.yaml'), 'utf8')).not.toContain('cdp_url')
    const r3 = await run({ ...base, bots: [], cdpSecretPaths: {} })
    expect(r3.out).toEqual({ bots: [], unit: null })
    expect(fs.existsSync(join(d, 'hands.json'))).toBe(false)
  })

  it('homebase moved-push tells every paired phone from this (new) home', async () => {
    const d = data()
    fs.writeFileSync(
      join(d, 'mobile-devices.json'),
      JSON.stringify({ devices: [{ id: 'p1', name: 'iPhone', tokenHash: 'x', createdAt: 1, lastSeenAt: 1, push: { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'a', auth: 'b' } } }] })
    )
    const sent: string[] = []
    const a = io({ HERMESAPP_DATA: d })
    const code = await main(['homebase', 'moved-push'], a.io, { send: async (sub) => void sent.push(sub.endpoint) })
    expect(a.err.join('')).toBe('')
    expect(code).toBe(0)
    expect(sent).toEqual(['https://web.push.apple.com/abc'])
    expect(JSON.parse(a.out.join(''))).toEqual({ sent: 1 })
  })
})
