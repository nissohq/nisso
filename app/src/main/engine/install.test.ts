// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import type { Progress } from '../../shared/engine'
import { builtinLayout, type BuiltinLayout } from './paths'
import { defaultSelfTest, installPack } from './install'
import { readEngineState, writeEngineState } from './state'
import { parsePackManifest } from './pack-manifest'
import type { PackRef } from './lock'
import { fakeFetch, isolateHome, tempUserData } from './fixtures'

const URL_ = 'https://packs.example.invalid/e-0.23.6-1.tar.gz'

async function codeOfAsync(p: Promise<unknown>): Promise<string | null> {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

interface Built {
  archive: Buffer
  ref: PackRef
  sig: string
}

/** A real pack archive (tar.gz of pack.json + a sh "engine"), signed with `key`. Local tar on local files only. */
function buildPack(work: string, key: KeyObject, o: { id?: string; manifestId?: string; exit?: number; script?: string; marker?: boolean; manifest?: Record<string, unknown> } = {}): Built {
  const id = o.id ?? 'e-0.23.6-1'
  const src = join(work, `src-${Math.random().toString(36).slice(2)}`)
  fs.mkdirSync(join(src, 'hermes', 'bin'), { recursive: true })
  fs.writeFileSync(
    join(src, 'pack.json'),
    JSON.stringify(
      o.manifest ?? {
        id: o.manifestId ?? id,
        kind: 'core',
        hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'hermes/bin/hermes' },
        audit: { gatewayFleetIsolated: false },
        updateMechanism: 'external'
      }
    )
  )
  fs.writeFileSync(join(src, 'hermes', 'bin', 'hermes'), o.script ?? `#!/bin/sh\necho "Hermes Agent v0.23.6"\nexit ${o.exit ?? 0}\n`, { mode: 0o755 })
  if (o.marker) fs.writeFileSync(join(src, '.selftest-ok'), id)
  const out = join(work, `${id}-${Math.random().toString(36).slice(2)}.tar.gz`)
  execFileSync('/usr/bin/tar', ['-czf', out, '-C', src, '.'], { env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' } })
  const archive = fs.readFileSync(out)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const sig = sign(null, Buffer.from(sha256, 'hex'), key).toString('base64')
  return { archive, sig, ref: { id, url: URL_, sha256, size: archive.length } }
}

describe('installPack', () => {
  let HOME: string
  let layout: BuiltinLayout
  let pem: string
  let priv: KeyObject
  let work: string
  beforeEach(() => {
    HOME = isolateHome()
    layout = builtinLayout(join(HOME, 'userData'))
    const kp = generateKeyPairSync('ed25519')
    pem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    priv = kp.privateKey
    work = join(HOME, 'work')
    fs.mkdirSync(work)
  })

  const serve = (b: Built, sig = b.sig) => fakeFetch({ [b.ref.url]: b.archive, [`${b.ref.url}.sig`]: sig })
  const tmpDirs = () => (fs.existsSync(layout.runtimeDir) ? fs.readdirSync(layout.runtimeDir).filter((n) => n.endsWith('.tmp')) : [])
  const seedState = () => {
    writeEngineState(layout, { ...readEngineState(layout), core: { ...readEngineState(layout).core, active: 'e-old', previous: null, activatedAt: 1 } })
    return fs.readFileSync(layout.stateFile)
  }

  it('activate: false installs next to the active pack without switching state', async () => {
    const before = seedState()
    const b = buildPack(work, priv)
    const r = await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, activate: false })
    expect(r.packId).toBe(b.ref.id)
    expect(fs.existsSync(join(layout.runtime(b.ref.id), '.selftest-ok'))).toBe(true)
    expect(fs.readFileSync(layout.stateFile)).toEqual(before)
  })

  it('installs a core pack and switches state', async () => {
    const b = buildPack(work, priv)
    const f = serve(b)
    const phases: Progress['phase'][] = []
    const r = await installPack({
      layout, ref: b.ref, kind: 'core', fetch: f.fetch, publicKey: pem, selfTest: defaultSelfTest,
      onProgress: (p) => phases.push(p.phase), now: () => 42
    })
    expect(r).toEqual({ packId: b.ref.id, dir: layout.runtime(b.ref.id) })
    expect(fs.existsSync(join(layout.runtime(b.ref.id), 'pack.json'))).toBe(true)
    const s = readEngineState(layout)
    expect(s.core).toEqual({ active: b.ref.id, previous: null, activatedAt: 42, verifying: null, snapshot: null, rollingBack: false })
    expect(fs.readdirSync(layout.downloadDir)).toEqual([])
    expect(tmpDirs()).toEqual([])
    expect(phases).toEqual(expect.arrayContaining(['download', 'verify', 'extract', 'selftest', 'done']))
    expect(phases.at(-1)).toBe('done')
  })

  it('review C: a full disk during extraction is engine.diskFull, not a damaged pack', async () => {
    const b = buildPack(work, priv)
    const extract = async () => {
      throw Object.assign(new Error('tar: write error: No space left on device'), { code: 1 })
    }
    const p = installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, extract })
    await expect(p).rejects.toMatchObject({ errorCode: 'engine.diskFull' })
    expect(tmpDirs()).toEqual([])
    const enospc = async () => {
      throw Object.assign(new Error('write'), { code: 'ENOSPC' })
    }
    const q = installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, extract: enospc })
    await expect(q).rejects.toMatchObject({ errorCode: 'engine.diskFull' })
  })

  it('installs into a path with spaces', async () => {
    layout = builtinLayout(tempUserData())
    expect(layout.root).toContain(' ')
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest })
    expect(readEngineState(layout).core.active).toBe(b.ref.id)
    expect(fs.existsSync(join(layout.runtime(b.ref.id), 'hermes', 'bin', 'hermes'))).toBe(true)
  })

  it('keeps the previous pack for rollback', async () => {
    const before = seedState()
    expect(before.length).toBeGreaterThan(0)
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, now: () => 7 })
    expect(readEngineState(layout).core).toEqual({ active: b.ref.id, previous: 'e-old', activatedAt: 7, verifying: null, snapshot: null, rollingBack: false })
  })

  it('a switch removes the overwritten previous pack dir (never the active one)', async () => {
    writeEngineState(layout, { ...readEngineState(layout), core: { ...readEngineState(layout).core, active: 'e-old', previous: 'e-older', activatedAt: 1 } })
    fs.mkdirSync(layout.runtime('e-older'), { recursive: true })
    fs.mkdirSync(layout.runtime('e-old'), { recursive: true })
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest })
    expect(readEngineState(layout).core.previous).toBe('e-old')
    expect(fs.existsSync(layout.runtime('e-older'))).toBe(false)
    expect(fs.existsSync(layout.runtime('e-old'))).toBe(true)
  })

  it('checksum mismatch leaves state untouched and removes tmp', async () => {
    const before = seedState()
    const b = buildPack(work, priv)
    const bad = { ...b.ref, sha256: 'c'.repeat(64) }
    const code = await codeOfAsync(installPack({ layout, ref: bad, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.packChecksum')
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
    expect(tmpDirs()).toEqual([])
    expect(fs.existsSync(join(layout.downloadDir, `${b.ref.id}.tar`))).toBe(false)
  })

  it('bad signature is refused', async () => {
    const before = seedState()
    const b = buildPack(work, priv)
    const other = generateKeyPairSync('ed25519').privateKey
    const forged = sign(null, Buffer.from(b.ref.sha256, 'hex'), other).toString('base64')
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b, forged).fetch, publicKey: pem, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.packSignature')
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
    expect(fs.existsSync(layout.runtime(b.ref.id))).toBe(false)
  })

  it('missing release key is refused before any download', async () => {
    const b = buildPack(work, priv)
    const f = serve(b)
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: f.fetch, publicKey: null, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.noReleaseKey')
    expect(f.calls).toEqual([])
    expect(fs.existsSync(layout.root)).toBe(false)
  })

  it('self-test failure rolls back', async () => {
    const before = seedState()
    const b = buildPack(work, priv, { exit: 1 })
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.selfTestFailed')
    expect(fs.existsSync(layout.runtime(b.ref.id))).toBe(false)
    expect(tmpDirs()).toEqual([])
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
  })

  it('the self-test runs with the isolated child env', async () => {
    process.env.HERMES_HOME = join(HOME, '.hermes')
    process.env.PG0_DATA = '/should/not/leak'
    try {
      const script = `#!/bin/sh\n[ "$HERMES_HOME" = '${layout.home}' ] || exit 3\n[ -z "$PG0_DATA" ] || exit 4\ncase "$PATH" in '${layout.binDir}':*) ;; *) exit 5;; esac\necho ok\n`
      const b = buildPack(work, priv, { script })
      await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest })
      expect(readEngineState(layout).core.active).toBe(b.ref.id)
    } finally {
      delete process.env.PG0_DATA
    }
  })

  it('the self-test runs at the final path before the state switch, then a marker is written', async () => {
    const before = seedState()
    const b = buildPack(work, priv)
    const seen: { dir: string; state: Buffer; marker: boolean }[] = []
    await installPack({
      layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem,
      selfTest: async (dir, m, l) => {
        seen.push({ dir, state: fs.readFileSync(layout.stateFile), marker: fs.existsSync(join(dir, '.selftest-ok')) })
        await defaultSelfTest(dir, m, l)
      }
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].dir).toBe(layout.runtime(b.ref.id))
    expect(seen[0].state.equals(before)).toBe(true)
    expect(seen[0].marker).toBe(false)
    expect(fs.existsSync(join(layout.runtime(b.ref.id), '.selftest-ok'))).toBe(true)
    expect(tmpDirs()).toEqual([])
  })

  it('a pack dir without the marker is installed again', async () => {
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest })
    fs.rmSync(join(layout.runtime(b.ref.id), '.selftest-ok'))
    writeEngineState(layout, { ...readEngineState(layout), core: { ...readEngineState(layout).core, active: 'e-old', previous: null, activatedAt: 1 } })
    const f2 = serve(b)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: f2.fetch, publicKey: pem, selfTest: defaultSelfTest })
    expect(f2.calls.length).toBeGreaterThan(0)
    expect(fs.existsSync(join(layout.runtime(b.ref.id), '.selftest-ok'))).toBe(true)
  })

  it('a marker shipped inside the archive does not skip the self-test', async () => {
    const before = seedState()
    const b = buildPack(work, priv, { marker: true, exit: 1 })
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.selfTestFailed')
    expect(fs.existsSync(layout.runtime(b.ref.id))).toBe(false)
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
  })

  it('the active pack dir is never removed, even when its self-test fails', async () => {
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest })
    const dir = layout.runtime(b.ref.id)
    fs.rmSync(join(dir, '.selftest-ok'))
    const stateBefore = fs.readFileSync(layout.stateFile)
    const f2 = serve(b)
    const code = await codeOfAsync(installPack({
      layout, ref: b.ref, kind: 'core', fetch: f2.fetch, publicKey: pem, selfTest: async () => { throw new Error('boom') }
    }))
    expect(code).toBe('engine.selfTestFailed')
    expect(fs.existsSync(join(dir, 'pack.json'))).toBe(true)
    expect(fs.readFileSync(layout.stateFile).equals(stateBefore)).toBe(true)
    expect(f2.calls).toEqual([])
    // A passing self-test re-marks the active pack in place, without a download.
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: f2.fetch, publicKey: pem, selfTest: defaultSelfTest })
    expect(fs.existsSync(join(dir, '.selftest-ok'))).toBe(true)
    expect(f2.calls).toEqual([])
  })

  it('the abort signal reaches every fetch', async () => {
    const b = buildPack(work, priv)
    const f = serve(b)
    const ac = new AbortController()
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: f.fetch, publicKey: pem, selfTest: defaultSelfTest, signal: ac.signal })
    expect(f.calls.map((c) => c.url)).toEqual([b.ref.url, `${b.ref.url}.sig`])
    // The pack download gets a signal derived from the caller's (plus its stall timer); the .sig fetch gets it as is.
    expect(f.calls[0].signal).not.toBeNull()
    expect(f.calls[1].signal).toBe(ac.signal)
  })

  it('an aborted install fails with downloadFailed and leaves state untouched', async () => {
    const before = seedState()
    const b = buildPack(work, priv)
    const ac = new AbortController()
    ac.abort()
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, signal: ac.signal }))
    expect(code).toBe('engine.downloadFailed')
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
  })

  it('second install of the same id is a no-op success', async () => {
    const b = buildPack(work, priv)
    await installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest, now: () => 1 })
    const stateBefore = fs.readFileSync(layout.stateFile)
    const f2 = serve(b)
    const r = await installPack({ layout, ref: b.ref, kind: 'core', fetch: f2.fetch, publicKey: pem, selfTest: defaultSelfTest, now: () => 2 })
    expect(r.packId).toBe(b.ref.id)
    expect(f2.calls).toEqual([])
    expect(fs.readFileSync(layout.stateFile).equals(stateBefore)).toBe(true)
  })

  it('pack.json id mismatch is refused', async () => {
    const before = seedState()
    const b = buildPack(work, priv, { manifestId: 'e-something-else' })
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'core', fetch: serve(b).fetch, publicKey: pem, selfTest: defaultSelfTest }))
    expect(code).toBe('engine.packInvalid')
    expect(fs.existsSync(layout.runtime(b.ref.id))).toBe(false)
    expect(tmpDirs()).toEqual([])
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
  })

  it('a kind mismatch is refused', async () => {
    const b = buildPack(work, priv)
    const code = await codeOfAsync(installPack({ layout, ref: b.ref, kind: 'memory', fetch: serve(b).fetch, publicKey: pem, selfTest: async () => undefined }))
    expect(code).toBe('engine.packInvalid')
    expect(readEngineState(layout).memory.active).toBeNull()
  })

  const localManifest = (id: string) => ({
    id, kind: 'memory-local', local: { site: 'local/site', model: 'local/model', python: '3.14' },
    audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
  })

  it('memory-local install sets memoryLocal.active, keeps the other packs and drops the previous local pack', async () => {
    const before = seedState()
    void before
    const b1 = buildPack(work, priv, { id: 'e-ml-1', manifest: localManifest('e-ml-1') })
    await installPack({ layout, ref: b1.ref, kind: 'memory-local', fetch: serve(b1).fetch, publicKey: pem, selfTest: async () => undefined })
    let s = readEngineState(layout)
    expect(s.memoryLocal.active).toBe('e-ml-1')
    expect(s.core.active).toBe('e-old')
    expect(s.memory.active).toBeNull()
    const b2 = buildPack(work, priv, { id: 'e-ml-2', manifest: localManifest('e-ml-2') })
    await installPack({ layout, ref: b2.ref, kind: 'memory-local', fetch: serve(b2).fetch, publicKey: pem, selfTest: async () => undefined })
    s = readEngineState(layout)
    expect(s.memoryLocal.active).toBe('e-ml-2')
    expect(fs.existsSync(layout.runtime('e-ml-1'))).toBe(false)
    expect(fs.existsSync(layout.runtime('e-ml-2'))).toBe(true)
  })

  it('progress events carry kind', async () => {
    const b = buildPack(work, priv, { id: 'e-ml-1', manifest: localManifest('e-ml-1') })
    const seen: Progress[] = []
    await installPack({ layout, ref: b.ref, kind: 'memory-local', fetch: serve(b).fetch, publicKey: pem, selfTest: async () => undefined, onProgress: (p) => seen.push(p) })
    expect(new Set(seen.map((p) => p.kind))).toEqual(new Set(['memory-local']))
    expect(seen.map((p) => p.phase)).toEqual(expect.arrayContaining(['download', 'verify', 'extract', 'selftest', 'done']))
  })

  it('cancel removes partial and leaves state unchanged; retry after cancel succeeds', async () => {
    const before = seedState()
    const b = buildPack(work, priv, { id: 'e-ml-1', manifest: localManifest('e-ml-1') })
    const ac = new AbortController()
    const f = fakeFetch({ [b.ref.url]: b.archive, [`${b.ref.url}.sig`]: b.sig }, { chunk: 64 })
    const p = installPack({
      layout, ref: b.ref, kind: 'memory-local', fetch: f.fetch, publicKey: pem, selfTest: async () => undefined, signal: ac.signal,
      onProgress: (e) => { if (e.phase === 'download' && e.received > 0) ac.abort() }
    })
    expect(await codeOfAsync(p)).toBe('engine.downloadFailed')
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
    const left = fs.existsSync(layout.downloadDir) ? fs.readdirSync(layout.downloadDir) : []
    expect(left).toEqual([])
    expect(fs.existsSync(layout.runtime('e-ml-1'))).toBe(false)
    expect(tmpDirs()).toEqual([])
    await installPack({ layout, ref: b.ref, kind: 'memory-local', fetch: serve(b).fetch, publicKey: pem, selfTest: async () => undefined })
    expect(readEngineState(layout).memoryLocal.active).toBe('e-ml-1')
  })

  it('a cancel during the self-test removes the pack and leaves state unchanged', async () => {
    const before = seedState()
    const b = buildPack(work, priv, { id: 'e-ml-1', manifest: localManifest('e-ml-1') })
    const ac = new AbortController()
    const p = installPack({ layout, ref: b.ref, kind: 'memory-local', fetch: serve(b).fetch, publicKey: pem, signal: ac.signal, selfTest: async () => ac.abort() })
    expect(await codeOfAsync(p)).toBe('engine.downloadFailed')
    expect(fs.readFileSync(layout.stateFile).equals(before)).toBe(true)
    expect(fs.existsSync(layout.runtime('e-ml-1'))).toBe(false)
  })

  it('readEngineState gives defaults for a missing or invalid file', () => {
    const d = readEngineState(layout)
    expect(d).toEqual({ core: { active: null, previous: null, activatedAt: null, verifying: null, snapshot: null, rollingBack: false }, memory: { active: null }, memoryLocal: { active: null }, ports: { serve: null, hindsight: null, postgres: null, llmBridge: null, hindsightInner: null, peerGate: null, peerPostgres: null }, lastHealthyAt: null, upgradeFailed: null, children: [] })
    fs.mkdirSync(layout.root, { recursive: true })
    fs.writeFileSync(layout.stateFile, '{"core": 5}')
    expect(readEngineState(layout)).toEqual(d)
  })
})

describe('engine state', () => {
  it('a state.json written before the child records still parses, with no children', () => {
    isolateHome()
    const l = builtinLayout(tempUserData())
    fs.mkdirSync(l.root, { recursive: true })
    const old = { core: { active: 'e-1', previous: null, activatedAt: 1 }, memory: { active: null }, ports: { serve: 51001, hindsight: null }, lastHealthyAt: null }
    fs.writeFileSync(l.stateFile, JSON.stringify(old))
    // An older file has no postgres port: null (picked at the next start).
    expect(readEngineState(l)).toEqual({ ...old, core: { ...old.core, verifying: null, snapshot: null, rollingBack: false }, memoryLocal: { active: null }, ports: { ...old.ports, postgres: null, llmBridge: null, hindsightInner: null, peerGate: null, peerPostgres: null }, upgradeFailed: null, children: [] })
  })
})

describe('defaultSelfTest (bundled plugins, memory-local)', () => {
  let layout: BuiltinLayout
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
    layout = builtinLayout(join(HOME, 'userData'))
  })

  const corePack = (id: string, o: { plugin?: boolean; python?: string; bridge?: boolean; bridgeFile?: boolean } = {}) => {
    const dir = layout.runtime(id)
    fs.mkdirSync(join(dir, 'hermes', 'bin'), { recursive: true })
    fs.writeFileSync(join(dir, 'hermes', 'bin', 'hermes'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const rel = 'hermes/hermes-agent/plugins/memory/nisso_memory'
    if (o.plugin) {
      fs.mkdirSync(join(dir, rel), { recursive: true })
      fs.writeFileSync(join(dir, rel, '__init__.py'), '')
      if (o.bridgeFile) fs.writeFileSync(join(dir, rel, 'llm_bridge.py'), '')
    }
    const m = { id, kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'hermes/bin/hermes', python: o.python }, plugins: { nissoMemory: rel, ...(o.bridge ? { llmBridge: true } : {}) }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' }
    fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify(m))
    return { dir, m: parsePackManifest(m) }
  }

  it('core selftest fails when declared plugin dir missing', async () => {
    const bad = corePack('e-core-1')
    expect(await codeOfAsync(defaultSelfTest(bad.dir, bad.m, layout))).toBeNull() // a plain Error: the reason
    await expect(defaultSelfTest(bad.dir, bad.m, layout)).rejects.toThrow(/nissoMemory missing/)
    const good = corePack('e-core-2', { plugin: true })
    await expect(defaultSelfTest(good.dir, good.m, layout)).resolves.toBeUndefined()
  })

  it('core selftest: a declared LLM bridge must be in the nisso_memory dir', async () => {
    const bad = corePack('e-core-b1', { plugin: true, bridge: true })
    await expect(defaultSelfTest(bad.dir, bad.m, layout)).rejects.toThrow(/llm_bridge.py missing/)
    const good = corePack('e-core-b2', { plugin: true, bridge: true, bridgeFile: true })
    await expect(defaultSelfTest(good.dir, good.m, layout)).resolves.toBeUndefined()
  })

  it('memory-local selftest imports through the active core venv in -I mode', async () => {
    const dir = layout.runtime('e-local-1')
    fs.mkdirSync(join(dir, 'local', 'site'), { recursive: true })
    fs.mkdirSync(join(dir, 'local', 'model'), { recursive: true })
    const m = parsePackManifest({ id: 'e-local-1', kind: 'memory-local', local: { site: 'local/site', model: 'local/model', python: '3.14' }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' })
    await expect(defaultSelfTest(dir, m, layout)).rejects.toThrow(/model_int8.onnx missing/)
    for (const f of ['model_int8.onnx', 'tokenizer.json']) fs.writeFileSync(join(dir, 'local', 'model', f), 'x')
    expect(await codeOfAsync(defaultSelfTest(dir, m, layout))).toBe('engine.coreRequired')
    const argsFile = join(HOME, 'args.txt')
    const core = corePack('e-core-3', { plugin: true, python: 'hermes/venv/bin/python3' })
    fs.mkdirSync(join(core.dir, 'hermes', 'venv', 'bin'), { recursive: true })
    fs.writeFileSync(join(core.dir, 'hermes', 'venv', 'bin', 'python3'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`, { mode: 0o755 })
    writeEngineState(layout, { ...readEngineState(layout), core: { ...readEngineState(layout).core, active: 'e-core-3' } })
    await expect(defaultSelfTest(dir, m, layout)).resolves.toBeUndefined()
    const argv = fs.readFileSync(argsFile, 'utf8').trim().split('\n')
    expect(argv[0]).toBe('-I')
    expect(argv[2]).toContain('import onnxruntime, tokenizers')
    expect(argv[3]).toBe(join(dir, 'local', 'site'))
  })
})
