// @vitest-environment node
// Task 31: the move carries Nisso memory as per-profile SQLite snapshots; Hindsight's database only in Hindsight mode.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureEngineHome, isolateHome, snapshotTree, tempUserData } from '../../main/engine/fixtures'
import { builtinLayout } from '../../main/engine/paths'
import { fts5Python, NISSO_CLI, pythonMemoryHome } from '../../main/memory/fixtures'
import type { RunCli } from '../../main/memory/sink'
import type { MemoryBackend } from '../../shared/engine'
import { nodeExec } from '../exec'
import { localSide } from './local-side'
import { readManifest } from './manifest'
import { nissoDb, nissoMoveTools } from './nisso'
import { fakeBuiltinEngine, fakeCounters, fakePg, seedUserData } from './test-support'

let engineHome: string
let engineBefore: Record<string, string>
beforeEach(() => {
  engineHome = fixtureEngineHome(isolateHome())
  engineBefore = snapshotTree(engineHome)
})
afterEach(() => {
  expect(snapshotTree(engineHome)).toEqual(engineBefore)
})

/** A copy of the live file stands in for the plugin's VACUUM INTO; every call is recorded. */
const fakeSnapshot = (calls: string[]) => async (home: string, out: string) => {
  calls.push(home)
  fs.mkdirSync(join(out, '..'), { recursive: true })
  fs.copyFileSync(nissoDb(home), out)
}

function side(userData: string, backend: MemoryBackend, o: { snapshot?: (home: string, out: string) => Promise<void> } = {}) {
  const engine = fakeBuiltinEngine(userData)
  const pg = fakePg(builtinLayout(userData))
  const snaps: string[] = []
  const probes = { chat: vi.fn(async () => true), hindsight: vi.fn(async () => false) }
  const s = localSide({
    engine,
    userData,
    brain: { stopTimers: vi.fn(), startTimers: vi.fn(), setReadOnly: vi.fn() },
    pg,
    pgConn: () => ({ port: 5544, db: 'hindsight' }),
    tar: nodeExec(),
    counters: fakeCounters(userData),
    probes,
    memory: { backend: () => backend, snapshot: o.snapshot ?? fakeSnapshot(snaps) },
    now: () => 1_700_000_000_000
  })
  return { s, engine, pg, snaps, probes }
}

/** The seeded userData plus a Nisso DB in the engine home and in profile `nim`. */
function seedNisso(userData: string, text = 'live'): void {
  seedUserData(userData)
  const L = builtinLayout(userData)
  for (const h of [L.home, join(L.home, 'profiles', 'nim')]) {
    fs.mkdirSync(join(h, 'nisso_memory'), { recursive: true })
    fs.writeFileSync(nissoDb(h), `${text}:${h === L.home ? 'default' : 'nim'}`)
  }
}

describe('move with Nisso memory (Task 31)', () => {
  it('backup snapshots each profile db', async () => {
    const ud = tempUserData()
    seedNisso(ud)
    const { s, snaps } = side(ud, 'nisso')
    const dir = await s.scratch('m')
    const m = await s.backup(dir)
    const L = builtinLayout(ud)
    expect(snaps).toEqual([L.home, join(L.home, 'profiles', 'nim')])
    expect(m.files.map((f) => f.name)).toEqual(['brain.tar', 'hermes.zip', 'nisso-memory/default.db', 'nisso-memory/nim.db'])
    expect(fs.readFileSync(join(dir, 'nisso-memory', 'nim.db'), 'utf8')).toBe('live:nim')
    expect(await s.verifyFiles(dir)).toEqual([])
  })

  it('backup has no pg dump in nisso mode (and one in Hindsight mode)', async () => {
    const ud = tempUserData()
    seedNisso(ud)
    const n = side(ud, 'nisso')
    const d1 = await n.s.scratch('m1')
    await n.s.backup(d1)
    expect(n.pg.calls).toEqual([])
    expect(fs.existsSync(join(d1, 'hindsight.dump'))).toBe(false)
    const h = side(ud, 'hindsight')
    const d2 = await h.s.scratch('m2')
    await h.s.backup(d2)
    expect(h.pg.calls).toEqual(['dump 5544 hindsight'])
    expect(readManifest(d2).files.map((f) => f.name)).toContain('nisso-memory/default.db')
  })

  it('restore places db before engine start; the zip copy goes aside; no pg0 for a Nisso backup', async () => {
    const src = tempUserData('Src')
    seedNisso(src, 'snapshot')
    const a = side(src, 'nisso')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    // The zip carries a (stale, live-WAL) copy: the snapshot must win.
    fs.writeFileSync(nissoDb(builtinLayout(src).home), 'stale-zip-copy')

    const tgt = tempUserData('Fresh')
    const L = builtinLayout(tgt)
    const t = side(tgt, 'nisso')
    await t.s.restore(dir)
    expect(fs.readFileSync(nissoDb(L.home), 'utf8')).toBe('snapshot:default')
    expect(fs.readFileSync(nissoDb(join(L.home, 'profiles', 'nim')), 'utf8')).toBe('snapshot:nim')
    expect(t.pg.calls).toEqual([])
    expect(t.engine.calls.some((c) => c.startsWith('start'))).toBe(false)
    // Nisso mode: the trial does not probe Hindsight.
    await t.s.trial()
    expect(t.probes.hindsight).not.toHaveBeenCalled()
  })

  it('restore places db before engine start (a Hindsight backup starts pg0 after the DBs are in place)', async () => {
    const src = tempUserData('Src')
    seedNisso(src, 'snapshot')
    const a = side(src, 'hindsight')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    const tgt = tempUserData('Fresh')
    const L = builtinLayout(tgt)
    const t = side(tgt, 'hindsight')
    const start = t.engine.start
    let dbAtStart: string | null = null
    t.engine.start = async (o) => {
      dbAtStart = fs.existsSync(nissoDb(L.home)) ? fs.readFileSync(nissoDb(L.home), 'utf8') : null
      return start(o)
    }
    await t.s.restore(dir)
    expect(dbAtStart).toBe('snapshot:default')
    expect(t.pg.calls).toEqual(['restore 5544 hindsight'])
  })

  it('review I2: a Hindsight backup restores onto a target whose backend is nisso (Hindsight forced for the dump)', async () => {
    const src = tempUserData('Src')
    seedNisso(src)
    const a = side(src, 'hindsight')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    const tgt = tempUserData('Fresh')
    const t = side(tgt, 'nisso')
    await t.s.restore(dir)
    expect(t.engine.starts).toEqual([{ gateway: false, hindsight: true }])
    expect(t.pg.calls).toEqual(['restore 5544 hindsight'])
  })

  it('re-review I2: undo of a Hindsight restore on a nisso target forces Hindsight to put its own database back', async () => {
    const src = tempUserData('Src')
    seedNisso(src)
    const a = side(src, 'hindsight')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    const tgt = tempUserData('Mixed')
    const L = builtinLayout(tgt)
    // The target runs nisso but still has Hindsight data of its own (an earlier switch away).
    fs.mkdirSync(L.hindsightPg0, { recursive: true })
    fs.writeFileSync(join(L.hindsightPg0, 'data.json'), 'mine')
    const t = side(tgt, 'nisso')
    await t.s.restore(dir, { overwrite: true })
    t.engine.starts.length = 0
    await t.s.undoRestore(dir)
    expect(t.engine.starts[0]).toEqual({ gateway: false, hindsight: true })
    expect(t.pg.calls).toEqual(['dump 5544 hindsight', 'restore 5544 hindsight', 'restore 5544 hindsight'])
    expect(fs.readFileSync(join(L.hindsightPg0, 'data.json'), 'utf8')).toBe('mine')
  })

  it('undo restores previous db', async () => {
    const src = tempUserData('Src')
    seedNisso(src, 'incoming')
    const a = side(src, 'nisso')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    const tgt = tempUserData('Target')
    seedNisso(tgt, 'mine')
    const L = builtinLayout(tgt)
    const t = side(tgt, 'nisso')
    await t.s.restore(dir, { overwrite: true })
    expect(fs.readFileSync(nissoDb(L.home), 'utf8')).toBe('incoming:default')
    await t.s.undoRestore(dir)
    expect(fs.readFileSync(nissoDb(L.home), 'utf8')).toBe('mine:default')
    expect(fs.readFileSync(nissoDb(join(L.home, 'profiles', 'nim')), 'utf8')).toBe('mine:nim')
  })

  it('a snapshot name outside the profile pattern is refused', async () => {
    const src = tempUserData('Src')
    seedNisso(src)
    const a = side(src, 'nisso')
    const dir = await a.s.scratch('m')
    await a.s.backup(dir)
    fs.renameSync(join(dir, 'nisso-memory', 'nim.db'), join(dir, 'nisso-memory', 'a b.db'))
    // The manifest no longer matches: refused before anything is touched.
    await expect(side(tempUserData('T'), 'nisso').s.restore(dir)).rejects.toThrow()
  })

  it.skipIf(!fts5Python())('the real CLI: stats counts live rows per profile; the snapshot is a consistent copy', async () => {
    const ud = tempUserData()
    seedUserData(ud)
    const L = builtinLayout(ud)
    pythonMemoryHome([{ content: 'The baker delivers on Tuesday' }, { content: 'The key of the storeroom is at the gate' }], L.home)
    pythonMemoryHome([{ content: "Nim's favourite colour is green" }], join(L.home, 'profiles', 'nim'))
    const run: RunCli = async (args, stdin) => {
      try {
        return { code: 0, stdout: execFileSync('python3', ['-I', NISSO_CLI, ...args], { input: stdin, encoding: 'utf8' }) }
      } catch (e) {
        return { code: 1, stdout: String((e as { stdout?: string }).stdout ?? '') }
      }
    }
    const tools = nissoMoveTools(run)
    expect(await tools.count(L.home)).toBe(2)
    expect(await tools.count(join(L.home, 'profiles', 'nim'))).toBe(1)
    const { s } = side(ud, 'nisso', { snapshot: tools.snapshot })
    const dir = await s.scratch('m')
    await s.backup(dir)
    const copy = join(dir, 'restored-home')
    fs.mkdirSync(join(copy, 'nisso_memory'), { recursive: true })
    fs.copyFileSync(join(dir, 'nisso-memory', 'default.db'), nissoDb(copy))
    expect(await tools.count(copy)).toBe(2)
  })
})
