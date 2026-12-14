// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureEngineHome, isolateHome, snapshotTree, tempUserData } from '../../main/engine/fixtures'
import { builtinLayout } from '../../main/engine/paths'
import { defaultEngineState, writeEngineState } from '../../main/engine/state'
import type { MoveProgress } from '../../shared/move'
import { main } from '../../server/cli'
import { nodeExec } from '../exec'
import { machineId } from '../homebase/machine-id'
import { isHomeHere, readHomeState, readPending, roleOf } from '../homebase/state'
import { reconcileWithPeer } from '../homebase/start-plan'
import { shellQuote, type SshTarget, type SshTransport } from '../ssh/transport'
import { BRAIN_FILES } from './brain-archive'
import { localSide } from './local-side'
import { recoverMove, runMove, tellPeer, type MoveJournal } from './machine'
import { remoteSide, sshTransfer } from './remote-side'
import { fakeBuiltinEngine, fakeCounters, fakePg, seedUserData } from './test-support'
import { fileCounterSources } from './counters'
import { frozenUntilRelaunch, macBrain } from '../../main/homebase/brain-control'
import { InboxStore } from '../../main/inbox/store'
import { StateFile } from '../../main/state-file'

/**
 * Two machines in one process: the "Mac" is a local side on userData A; the "VPS" is a remote side whose SSH is a
 * local fake: `run` puts the argv through a real POSIX shell (as sshd would) and calls the server CLI in-process on
 * userData B; `push`/`pull` copy the directory. No ssh, no network, no ~/.ssh.
 */
const CLI = '/home/hermesapp/bin/hermesapp-brain'
const TARGET: SshTarget = { host: 'nisso-vps', user: 'hermesapp', keyFile: '/nonexistent/key', knownHostsFile: '/nonexistent/known_hosts' }

let engineHome: string
let engineBefore: Record<string, string>
beforeEach(() => {
  engineHome = fixtureEngineHome(isolateHome())
  engineBefore = snapshotTree(engineHome)
})
afterEach(() => {
  expect(snapshotTree(engineHome)).toEqual(engineBefore)
})

const noop = { stopTimers: () => undefined, startTimers: () => undefined, setReadOnly: () => undefined }
function sideFor(dataDir: string, engine = fakeBuiltinEngine(dataDir)) {
  return localSide({
    engine,
    userData: dataDir,
    brain: noop,
    pg: fakePg(builtinLayout(dataDir)),
    pgConn: () => ({ port: 5544, db: 'hindsight' }),
    tar: nodeExec(),
    counters: fakeCounters(dataDir),
    probes: { chat: async () => true, hindsight: async () => true }
  })
}

/** What a POSIX shell makes of the remote command line. */
function shellSplit(cmd: string): string[] {
  const out = execFileSync('/bin/sh', ['-c', 'eval "set -- $1"; for a in "$@"; do printf "%s\\0" "$a"; done', 'sh', cmd])
  return out.toString('utf8').split('\0').slice(0, -1)
}

/** `down`: the link is gone (every call fails as ssh would, 255); `failOn`: the link drops at that move step. */
function fakeSsh(vpsData: string, o: { corrupt?: boolean; ctl?: { down: boolean; failOn?: string } } = {}): SshTransport & { runs: string[][] } {
  const runs: string[][] = []
  const copy = (from: string, to: string) => {
    fs.mkdirSync(to, { recursive: true })
    fs.cpSync(from, to, { recursive: true })
  }
  return {
    runs,
    run: async (_t, argv) => {
      const remote = shellSplit(argv.map(shellQuote).join(' '))
      if (o.ctl && (o.ctl.down || remote[2] === o.ctl.failOn)) {
        o.ctl.down = true
        return { code: 255, stdout: '', stderr: 'ssh: connect to host nisso-vps port 22: Connection timed out' }
      }
      runs.push(remote)
      expect(remote[0]).toBe(CLI)
      const out: string[] = []
      const err: string[] = []
      const code = await main(remote.slice(1), { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), env: { HERMESAPP_DATA: vpsData } }, { side: (d) => sideFor(d) })
      return { code, stdout: out.join(''), stderr: err.join('') }
    },
    push: async (_t, local, remote) => {
      copy(local, remote)
      if (o.corrupt) {
        const zip = join(remote, 'hermes.zip')
        const b = fs.readFileSync(zip)
        b[Math.floor(b.length / 2)] ^= 0x01
        fs.writeFileSync(zip, b)
      }
    },
    pull: async (_t, remote, local) => copy(remote, local)
  }
}

/** sha256 of every brain file (dirs: their whole tree). */
function brainShas(userData: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of BRAIN_FILES) {
    const p = join(userData, f.replace(/\/$/, ''))
    if (!fs.existsSync(p)) continue
    out[f] = fs.statSync(p).isDirectory() ? snapshotTree(p) : createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  }
  return out
}

/** A machine with the same pack but no engine home yet (a fresh VPS). */
function freshVps(): string {
  const b = tempUserData('VPS brain')
  writeEngineState(builtinLayout(b), { ...defaultEngineState(), core: { ...defaultEngineState().core, active: 'core-1.0.0' }, memory: { active: 'memory-1.0.0' } })
  return b
}

async function move(source: ReturnType<typeof sideFor> | ReturnType<typeof remoteSide>, target: ReturnType<typeof sideFor> | ReturnType<typeof remoteSide>, ssh: SshTransport, remote: ReturnType<typeof remoteSide>) {
  const progress: MoveProgress[] = []
  const result = await runMove({ source, target, transfer: sshTransfer(ssh, TARGET, remote), allowOverwrite: false, onProgress: (p) => progress.push(p), pauseWaitMs: 5000 })
  return { result, last: progress[progress.length - 1] }
}

describe('two machines', () => {
  it('two-machines: Mac → VPS → Mac round trip keeps every count and every brain file\'s sha256', async () => {
    const a = tempUserData('Mac userData')
    seedUserData(a)
    const b = freshVps()
    const countsBefore = await fakeCounters(a)()
    const brainBefore = brainShas(a)
    const ssh = fakeSsh(b)
    const vps = remoteSide(ssh, TARGET, CLI)
    const mac = sideFor(a)
    const macId = machineId(a)
    const vpsId = machineId(b)

    // Mac -> VPS
    const there = await move(mac, vps, ssh, vps)
    expect(there.last.error).toBeNull()
    expect(there.result).toBe('moved')
    expect(await fakeCounters(b)()).toEqual(countsBefore)
    expect(brainShas(b)).toEqual(brainBefore)
    const sa = readHomeState(join(a, 'homebase'))!
    const sb = readHomeState(join(b, 'homebase'))!
    expect(sb).toMatchObject({ generation: 1, home: vpsId })
    expect(sa).toEqual(sb)
    expect(roleOf(sa, macId)).toBe('guest')
    expect(roleOf(sb, vpsId)).toBe('home')
    const macResting = fs.readdirSync(builtinLayout(a).root).filter((n) => n.startsWith('home.resting-'))
    expect(macResting).toHaveLength(1)
    expect(fs.existsSync(builtinLayout(a).home)).toBe(false)
    expect(fs.existsSync(join(b, 'tokens.bin'))).toBe(false) // sealed tokens never travel
    expect(ssh.runs.some((r) => r[1] === 'move' && r[2] === 'pending')).toBe(true)

    // VPS -> Mac
    const back = await move(vps, mac, ssh, vps)
    expect(back.last.error).toBeNull()
    expect(back.result).toBe('moved')
    expect(await fakeCounters(a)()).toEqual(countsBefore)
    expect(brainShas(a)).toEqual(brainBefore)
    const sa2 = readHomeState(join(a, 'homebase'))!
    const sb2 = readHomeState(join(b, 'homebase'))!
    expect(sa2).toMatchObject({ generation: 2, home: macId, homeId: sa.homeId })
    expect(sb2).toEqual(sa2)
    expect(roleOf(sb2, vpsId)).toBe('guest')
    expect(fs.readdirSync(builtinLayout(b).root).filter((n) => n.startsWith('home.resting-'))).toHaveLength(1)
    // Nothing was deleted on the Mac: the first resting home is still there.
    expect(fs.readdirSync(builtinLayout(a).root).filter((n) => n.startsWith('home.resting-'))).toEqual(macResting)
  })

  it('two-machines: a corrupted transfer (one byte flipped in hermes.zip by the fake push) fails at transfer and rolls back', async () => {
    const a = tempUserData('Mac userData')
    seedUserData(a)
    const b = freshVps()
    const homeBefore = snapshotTree(builtinLayout(a).home)
    const ssh = fakeSsh(b, { corrupt: true })
    const vps = remoteSide(ssh, TARGET, CLI)
    const macEngine = fakeBuiltinEngine(a)
    const mac = sideFor(a, macEngine)
    const { result, last } = await move(mac, vps, ssh, vps)
    expect(result).toBe('rolledBack')
    expect(last.steps.transfer).toBe('failed')
    expect(last).toMatchObject({ error: 'homebase.transferCorrupt', errorParams: { name: 'hermes.zip' } })
    // The Mac paused, then resumed; it never stopped its engine or went guest.
    expect(macEngine.calls.map((c) => c.split(' ')[1] ?? c)).toEqual(['pause', 'backup', 'resume'])
    // The Mac is still the home, untouched; the VPS got nothing in force.
    expect(readHomeState(join(a, 'homebase'))).toBeNull()
    expect(snapshotTree(builtinLayout(a).home)).toEqual(homeBefore)
    expect(readHomeState(join(b, 'homebase'))).toBeNull()
    expect(fs.existsSync(builtinLayout(b).home)).toBe(false)
    expect(ssh.runs.map((r) => r[2])).not.toContain('restore')
  })

  it('C1: the target committed, the link dropped before go-live; at the next start the source wins and the VPS stands down', async () => {
    const a = tempUserData('Mac userData')
    seedUserData(a)
    const b = freshVps()
    const ctl: { down: boolean; failOn?: string } = { down: false, failOn: 'go-live' }
    const ssh = fakeSsh(b, { ctl })
    const vps = remoteSide(ssh, TARGET, CLI)
    const mac = sideFor(a)
    const macId = machineId(a)
    const vpsId = machineId(b)
    const { result } = await move(mac, vps, ssh, vps)
    expect(result).toBe('rolledBack')
    // Split brain on disk: the VPS committed gen 1 (home VPS); the Mac reclaimed with gen 2.
    expect(readHomeState(join(b, 'homebase'))).toMatchObject({ generation: 1, home: vpsId })
    expect(readHomeState(join(a, 'homebase'))).toMatchObject({ generation: 2, home: macId })
    expect(isHomeHere(join(b, 'homebase'), vpsId)).toBe(true)

    // The link is back; the Mac starts: it asks the VPS, wins on generation and tells it.
    ctl.down = false
    ctl.failOn = undefined
    const peer = { id: vpsId, kind: 'vps' as const, name: 'v', tailnetName: 'v.ts.net', url: 'https://v.ts.net' }
    const st = readHomeState(join(a, 'homebase'))!
    const { writeHomeState } = await import('../homebase/state')
    writeHomeState(join(a, 'homebase'), { ...st, peers: [peer] })
    const r = await reconcileWithPeer({
      userData: a,
      askPeer: async () => {
        const out = await ssh.run(TARGET, [CLI, 'homebase', 'show'])
        return out.code === 0 ? { state: JSON.parse(out.stdout) } : 'unreachable'
      },
      converge: (winner) => tellPeer(vps, winner, vpsId)
    })
    expect(r.conflict).toBe(false)
    expect(readHomeState(join(b, 'homebase'))).toMatchObject({ generation: 2, home: macId })
    expect(isHomeHere(join(b, 'homebase'), vpsId)).toBe(false)
    expect(ssh.runs.at(-1)).toEqual([CLI, 'move', 'go-guest'])
  })

  /** Runs a move that "crashes" (never returns) at `hangAt` on the VPS side; returns the journal at that moment. */
  async function crashAt(hangAt: 'commitPending' | 'trial') {
    const a = tempUserData('Mac userData')
    seedUserData(a)
    const b = freshVps()
    const ssh = fakeSsh(b)
    const vps = remoteSide(ssh, TARGET, CLI)
    const macEngine = fakeBuiltinEngine(a)
    const mac = sideFor(a, macEngine)
    let journal: MoveJournal | null = null
    let reached = false
    const hanging = { ...vps, [hangAt]: () => ((reached = true), new Promise(() => undefined)) }
    void runMove({ source: mac, target: hanging, transfer: sshTransfer(ssh, TARGET, hanging), allowOverwrite: false, onProgress: () => undefined, pauseWaitMs: 5000, journal: { save: (j) => void (journal = j), clear: () => void (journal = null) } })
    for (let i = 0; i < 400 && !reached; i++) await new Promise((r) => setTimeout(r, 10))
    expect(reached).toBe(true)
    return { a, b, vps, mac, macEngine, journal: journal! }
  }

  it('I10: a crash after the source wrote the next state resumes forward at the next start', async () => {
    const { a, b, vps, mac, journal } = await crashAt('commitPending')
    expect(journal).toMatchObject({ step: 'switch', sourceWrote: true, paused: true })
    expect(readPending(join(b, 'homebase'))?.generation).toBe(1)
    // The Mac app restarts: a fresh local side over the same userData.
    expect(await recoverMove(journal, { source: sideFor(a), target: vps })).toBe('resumed')
    void mac
    expect(isHomeHere(join(b, 'homebase'), machineId(b))).toBe(true)
    expect(roleOf(readHomeState(join(a, 'homebase')), machineId(a))).toBe('guest')
  })

  it('I10: a crash before the switch rolls everything back: trial stopped, target restore undone, source resumed', async () => {
    const { a, b, vps, journal } = await crashAt('trial')
    expect(journal).toMatchObject({ step: 'verify', sourceWrote: false, paused: true, restoreStarted: true })
    expect(fs.existsSync(builtinLayout(b).home)).toBe(true)
    const engine = fakeBuiltinEngine(a)
    expect(await recoverMove(journal, { source: sideFor(a, engine), target: vps })).toBe('rolledBack')
    expect(engine.calls.some((c) => c.startsWith('cli resume'))).toBe(true)
    // The VPS's restored home went aside (never deleted); nothing is in force there.
    expect(fs.existsSync(builtinLayout(b).home)).toBe(false)
    expect(fs.readdirSync(builtinLayout(b).root).filter((n) => n.startsWith('home.rolledback-'))).toHaveLength(1)
    expect(readHomeState(join(b, 'homebase'))).toBeNull()
    expect(readHomeState(join(a, 'homebase'))).toBeNull() // the Mac is still today's home
  })

  it('I10: with the other machine unreachable the journal stays (stuck)', async () => {
    const { a, journal } = await crashAt('commitPending')
    const ctl = { down: true }
    const dead = remoteSide(fakeSsh(tempUserData('x'), { ctl }), TARGET, CLI)
    expect(await recoverMove(journal, { source: sideFor(a), target: dead })).toBe('stuck')
  })

  it('I5: VPS → Mac verify counts the restored files (not the running app\'s stores), and the frozen app cannot overwrite them', async () => {
    const a = tempUserData('Mac userData')
    seedUserData(a)
    const inbox = JSON.stringify({ v: 2, items: [{ key: 'a', at: 1 }, { key: 'b', at: 2 }, { key: 'c', at: 3 }], dismissed: [] })
    fs.writeFileSync(join(a, 'state.json'), inbox)
    const b = freshVps()
    const ssh = fakeSsh(b)
    const vps = remoteSide(ssh, TARGET, CLI)
    const counters = (ud: string) => async () => {
      const f = fileCounterSources(ud)
      return { ...(await fakeCounters(ud)()), inboxItems: f.inbox.items().length }
    }
    const macSide = (brain: { stopTimers(): void; startTimers(): void; setReadOnly(on: boolean): void } = noop) =>
      localSide({ engine: fakeBuiltinEngine(a), userData: a, brain, pg: fakePg(builtinLayout(a)), pgConn: () => ({ port: 5544, db: 'hindsight' }), tar: nodeExec(), counters: counters(a), probes: { chat: async () => true, hindsight: async () => true } })
    expect((await move(macSide(), vps, ssh, vps)).result).toBe('moved')

    // The Mac is a guest now and its running app holds a stale, empty inbox in memory.
    fs.writeFileSync(join(a, 'state.json'), JSON.stringify({ v: 2, items: [], dismissed: [] }))
    const running = new InboxStore(new StateFile(join(a, 'state.json')))
    const vpsCounts = await counters(b)()
    expect(vpsCounts.inboxItems).toBe(3)
    const brain = macBrain(a, { relaunchLater: () => undefined })
    const back = await move(vps, frozenUntilRelaunch(macSide(brain), brain), ssh, vps)
    expect(back.last.error).toBeNull()
    expect(back.result).toBe('moved')
    expect(fileCounterSources(a).inbox.items()).toHaveLength(3)
    expect(running.items()).toHaveLength(0)
    // The stale store writes (a poller, a click): held back, the restored file stays.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    running.upsertExternal({ key: 'stale', kind: 'homebase', title: 'x', who: 'x', at: 9 } as never)
    expect(fileCounterSources(a).inbox.items()).toHaveLength(3)
    brain.setReadOnly(false)
    vi.restoreAllMocks()
  })
})
