import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { Progress } from '../../shared/engine'
import { downloadResumable, withDownloadRetry, type RetryPolicy } from './download'
import { assertNoEscapingLinks, systemTarExtract, type Extractor } from './extract'
import type { PackKind, PackRef } from './lock'
import { readHindsightEnv } from './builtin-config'
import { childEnv, hindsightModelDirs } from './env'
import { corePython, llmBridgeEntry, memoryLocalDir, readPackManifest, type PackManifest } from './pack-manifest'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import { requireReleaseKey } from './release-key'
import { dropUnreferencedPack, readEngineState, writeEngineState } from './state'
import { sha256File, verifyPackSignature } from './verify'

const run = promisify(execFile)
const SELF_TEST_TIMEOUT_MS = 30_000
const SIG_MAX_BYTES = 4096

export interface InstallOptions {
  layout: BuiltinLayout
  ref: PackRef
  kind: PackKind
  fetch: typeof fetch
  publicKey: string | null
  extract?: Extractor
  /** Runs on the extracted tmp dir before the switch; also gets the layout (for the child env). */
  selfTest: (dir: string, m: PackManifest, layout: BuiltinLayout) => Promise<void>
  onProgress?: (p: Progress) => void
  now?: () => number
  /** Aborts the pack and signature downloads (`engine.downloadFailed`, the `.part` is kept). */
  signal?: AbortSignal
  /** false: install and self-test only, state.json untouched (the pack upgrade switches later). Default true. */
  activate?: boolean
  /** Retries of the pack and signature downloads (default: one try). Real installs pass DOWNLOAD_RETRY. */
  retry?: RetryPolicy
}

/** Written into a pack dir after its self-test passed at the final path; a dir without it is not installed. */
export const SELFTEST_MARKER = '.selftest-ok'

/** The installed pack's manifest when `dir` holds a self-tested pack with this id and kind, else null. */
function installedManifest(dir: string, ref: PackRef, kind: PackKind): PackManifest | null {
  try {
    if (fs.readFileSync(join(dir, SELFTEST_MARKER), 'utf8').trim() !== ref.id) return null
    const m = readPackManifest(dir)
    return m.id === ref.id && m.kind === kind ? m : null
  } catch {
    return null
  }
}

/** `dir`'s manifest when it holds this pack (self-tested or not), else null. */
function presentManifest(dir: string, ref: PackRef, kind: PackKind): PackManifest | null {
  try {
    const m = readPackManifest(dir)
    return m.id === ref.id && m.kind === kind ? m : null
  } catch {
    return null
  }
}

export async function fetchSignature(f: typeof fetch, url: string, signal?: AbortSignal): Promise<string> {
  try {
    const res = await f(url, { signal })
    if (!res.ok) throw new Error(String(res.status))
    const text = (await res.text()).trim()
    if (!text || text.length > SIG_MAX_BYTES) throw new Error('bad signature asset')
    return text
  } catch {
    throw new LocalizedError('engine.downloadFailed')
  }
}

const selfTestError = (e: unknown) =>
  new LocalizedError('engine.selfTestFailed', { reason: decodeError(e)?.code ?? String(e instanceof Error ? e.message : e).slice(0, 200) })

/** Spec §4 "Download and install": key check, download + `.sig`, sha256, ed25519, extract to `<id>.tmp`, manifest check,
 * rename to the final dir, self-test there (packs need not be relocatable after the test), marker, then state.json.
 * Any throw before the marker leaves state.json byte-identical; the active pack's dir is never removed. */
/** A full disk (ENOSPC from a write, or tar's "No space left on device") is its own localized error (review C). */
const isDiskFull = (e: unknown): boolean => {
  const err = e as { code?: unknown; message?: unknown; stderr?: unknown } | null
  return !!err && (err.code === 'ENOSPC' || /no space left on device/i.test(`${String(err.message ?? '')} ${String(err.stderr ?? '')}`))
}

export async function installPack(o: InstallOptions): Promise<{ packId: string; dir: string }> {
  try {
    return await installPackNow(o)
  } catch (e) {
    if (isDiskFull(e)) throw new LocalizedError('engine.diskFull')
    throw e
  }
}

async function installPackNow(o: InstallOptions): Promise<{ packId: string; dir: string }> {
  const { layout, ref, kind } = o
  const key = requireReleaseKey(o.publicKey)
  const now = o.now ?? Date.now
  const progress = (phase: Progress['phase'], received = 0, total = 0) => o.onProgress?.({ kind, phase, received, total })
  const dir = assertBuiltinPath(layout.runtime(ref.id), layout)
  const archive = assertBuiltinPath(join(layout.downloadDir, `${ref.id}.tar`), layout)
  const marker = join(dir, SELFTEST_MARKER)
  const before = readEngineState(layout)
  const isActive = (kind === 'core' ? before.core.active : kind === 'memory' ? before.memory.active : before.memoryLocal.active) === ref.id
  /** A cancel between the phases: nothing after it runs, state.json stays as it was. */
  const checkCancel = () => {
    if (o.signal?.aborted) throw new LocalizedError('engine.downloadFailed')
  }

  if (!installedManifest(dir, ref, kind)) {
    const present = isActive && fs.existsSync(dir) ? presentManifest(dir, ref, kind) : null
    if (isActive && fs.existsSync(dir)) {
      // The running pack lost its marker: re-test it in place, never delete it.
      if (!present) throw new LocalizedError('engine.packInvalid')
      progress('selftest')
      try {
        await o.selfTest(dir, present, layout)
      } catch (e) {
        throw selfTestError(e)
      }
      fs.writeFileSync(marker, ref.id)
    } else {
      fs.mkdirSync(layout.downloadDir, { recursive: true })
      const complete = fs.existsSync(archive) && fs.statSync(archive).size === ref.size
      if (!complete) {
        await withDownloadRetry(
          () =>
            downloadResumable({
              url: ref.url, dest: archive, size: ref.size, fetch: o.fetch, signal: o.signal,
              onProgress: (r, t) => progress('download', r, t)
            }),
          o.retry,
          o.signal
        )
      }
      const sig = await withDownloadRetry(() => fetchSignature(o.fetch, `${ref.url}.sig`, o.signal), o.retry, o.signal)
      checkCancel()

      progress('verify')
      const sha = await sha256File(archive)
      if (sha !== ref.sha256) {
        fs.rmSync(archive, { force: true })
        throw new LocalizedError('engine.packChecksum')
      }
      if (!verifyPackSignature(sha, sig, key)) {
        fs.rmSync(archive, { force: true })
        throw new LocalizedError('engine.packSignature')
      }

      const tmp = assertBuiltinPath(`${dir}.tmp`, layout)
      fs.rmSync(tmp, { recursive: true, force: true })
      fs.mkdirSync(tmp, { recursive: true })
      let m: PackManifest
      try {
        progress('extract')
        try {
          await (o.extract ?? systemTarExtract)(archive, tmp)
        } catch (e) {
          if (isDiskFull(e)) throw e
          throw new LocalizedError('engine.packInvalid')
        }
        assertNoEscapingLinks(tmp)
        // Only a passing self-test here may write the marker; one shipped in the archive counts for nothing.
        fs.rmSync(join(tmp, SELFTEST_MARKER), { recursive: true, force: true })
        m = readPackManifest(tmp)
        if (m.id !== ref.id || m.kind !== kind) throw new LocalizedError('engine.packInvalid')
        // A leftover, untested dir under the final name (not the active pack, see above) is replaced.
        fs.rmSync(dir, { recursive: true, force: true })
        fs.renameSync(tmp, dir)
      } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true })
        throw e
      }
      progress('selftest')
      try {
        checkCancel()
        await o.selfTest(dir, m, layout)
        checkCancel()
      } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true })
        if (o.signal?.aborted) throw e
        throw selfTestError(e)
      }
      fs.writeFileSync(marker, ref.id)
    }
  }

  const s = readEngineState(layout)
  if (o.activate === false) {
    /* installed next to the active pack; upgrade.ts switches after its backup */
  } else if (kind === 'core' && s.core.active !== ref.id) {
    writeEngineState(layout, { ...s, core: { ...s.core, previous: s.core.active, active: ref.id, activatedAt: now() } })
    dropUnreferencedPack(layout, s.core.previous)
  } else if (kind === 'memory' && s.memory.active !== ref.id) {
    writeEngineState(layout, { ...s, memory: { active: ref.id } })
  } else if (kind === 'memory-local' && s.memoryLocal.active !== ref.id) {
    // The previous local pack is dropped once nothing references it (the embedder reopens at the next start).
    writeEngineState(layout, { ...s, memoryLocal: { active: ref.id } })
    dropUnreferencedPack(layout, s.memoryLocal.active)
  }
  fs.rmSync(archive, { force: true })
  progress('done', ref.size, ref.size)
  return { packId: ref.id, dir }
}

/** Core: every bundled memory plugin it declares is in place (a dir with `__init__.py`), then `<entry> --version` exits 0.
 * Memory: the pack's python imports `hindsight_api`. memory-local: the active core's venv interpreter imports
 * `onnxruntime` and `tokenizers` from the pack's site dir (appended in `-I` mode: PYTHONPATH would be ignored, and
 * numpy comes from the core venv), and the model files are there. 30 s timeout each, in the same isolated child env
 * the supervisor uses. */
export async function defaultSelfTest(dir: string, m: PackManifest, layout: BuiltinLayout): Promise<void> {
  if (m.kind === 'core') {
    if (!m.hermes) throw new LocalizedError('engine.packInvalid')
    for (const [name, rel] of Object.entries(m.plugins ?? {})) {
      if (typeof rel === 'string' && !fs.existsSync(join(dir, rel, '__init__.py'))) throw new Error(`bundled plugin ${name} missing`)
    }
    const bridge = llmBridgeEntry(dir, m)
    if (bridge && !fs.existsSync(join(dirname(bridge.script), 'llm_bridge.py'))) throw new Error('bundled LLM bridge llm_bridge.py missing')
    const env = childEnv('engine', layout)
    await run(join(dir, m.hermes.entry), ['--version'], { cwd: dir, env, timeout: SELF_TEST_TIMEOUT_MS })
  } else if (m.kind === 'memory-local') {
    const local = memoryLocalDir(dir, m)
    if (!local || !m.local) throw new LocalizedError('engine.packInvalid')
    for (const f of ['model_int8.onnx', 'tokenizer.json']) {
      if (!fs.existsSync(join(dir, m.local.model, f))) throw new Error(`memory-local model file ${f} missing`)
    }
    const core = activeCore(layout)
    if (!core) throw new LocalizedError('engine.coreRequired')
    const env = childEnv('engine', layout)
    const code = 'import sys; sys.path.append(sys.argv[1]); import onnxruntime, tokenizers'
    await run(core, ['-I', '-c', code, join(dir, m.local.site)], { cwd: dir, env, timeout: SELF_TEST_TIMEOUT_MS })
  } else {
    if (!m.hindsight) throw new LocalizedError('engine.packInvalid')
    const env = childEnv('hindsight', layout, process.env, readHindsightEnv(layout), { hindsightModels: hindsightModelDirs(dir, m) })
    await run(join(dir, m.hindsight.python), ['-c', 'import hindsight_api'], { cwd: dir, env, timeout: SELF_TEST_TIMEOUT_MS })
  }
}

/** The active core pack's venv interpreter, or null without an active, readable core. */
function activeCore(layout: BuiltinLayout): string | null {
  const id = readEngineState(layout).core.active
  if (!id) return null
  try {
    const dir = layout.runtime(id)
    return corePython(dir, readPackManifest(dir))
  } catch {
    return null
  }
}
