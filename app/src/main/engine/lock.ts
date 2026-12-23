import fs from 'node:fs'
import * as z from 'zod'
import { LocalizedError } from '../../shared/i18n/errors'
import type { EnginePackKind } from '../../shared/engine'
import bundledLock from '../../../engine.lock.json' with { type: 'json' }
import { ENGINE_TEST_BUILD, type EngineTestBuild } from './test-build'

/** One downloadable, pinned pack. */
const urlWith = (protocols: string[]) =>
  z.string().refine((u) => {
    try {
      return protocols.includes(new URL(u).protocol)
    } catch {
      return false
    }
  })

const PackRefSchema = z.object({
  id: z.string().regex(/^e-[0-9A-Za-z.+-]{1,60}$/),
  url: urlWith(['https:']),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive()
})

/** memory-local (the local embedder) may be absent from older locks and test builds. */
const PlatformPacksSchema = z.object({ core: PackRefSchema, memory: PackRefSchema.nullable(), 'memory-local': PackRefSchema.nullable().optional() })

/**
 * The VPS server pack of one Linux arch (spec 30 §1: brain-app, node, the Linux engine pack, units), downloaded by
 * "Add a VPS" and checked like an engine pack (sha256 + the same ed25519 release key). `coreId` is the id of the
 * engine pack inside it: a move needs the same core pack id on both machines.
 */
const ServerPackRefSchema = z.object({
  url: urlWith(['https:']),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
  coreId: PackRefSchema.shape.id
})

/** The speech model of dictation: one id for its files, each downloaded and checked by itself. Id and names become paths. */
const DictationPinSchema = z.object({
  id: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,60}$/),
  files: z.array(z.object({ name: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,60}$/), url: urlWith(['https:']), sha256: PackRefSchema.shape.sha256, size: PackRefSchema.shape.size })).min(1)
})

const EngineLockSchema = z.object({
  schema: z.literal(1),
  hermes: z.object({ tag: z.string().min(1), commit: z.string().regex(/^[0-9a-f]{7,40}$/) }),
  hindsight: z.object({ version: z.string().min(1) }),
  python: z.object({ hermes: z.string().min(1), hindsight: z.string().min(1) }),
  external: z.object({ tested: z.object({ min: z.string().min(1), maxExclusive: z.string().min(1) }) }),
  packs: z.object({ 'darwin-arm64': PlatformPacksSchema.optional() }),
  /** The VPS server packs (absent in older locks and until a release pins them). */
  server: z.object({ 'linux-x64': ServerPackRefSchema.optional(), 'linux-arm64': ServerPackRefSchema.optional() }).optional(),
  /** The Linux Hindsight packs, sent to a VPS only when this Mac uses Hindsight (absent in older locks). */
  serverMemory: z.object({ 'linux-x64': PackRefSchema.optional(), 'linux-arm64': PackRefSchema.optional() }).optional(),
  /** Absent in older locks: no dictation then. */
  dictation: DictationPinSchema.optional()
})

export type PackRef = z.infer<typeof PackRefSchema>
export type ServerPackRef = z.infer<typeof ServerPackRefSchema>
export type DictationPin = z.infer<typeof DictationPinSchema>
export type PackKind = EnginePackKind
export type EngineLock = z.infer<typeof EngineLockSchema>

/** The lock, validated; `engine.lockInvalid` otherwise. */
export function parseLock(v: unknown): EngineLock {
  const r = EngineLockSchema.safeParse(v)
  if (!r.success) throw new LocalizedError('engine.lockInvalid')
  return r.data
}

/** The coexistence test build only (test-build.ts): its packs may sit at file:// urls (a local kit). */
const TestLockSchema = EngineLockSchema.extend({
  packs: z.object({
    'darwin-arm64': z.object({
      core: PackRefSchema.extend({ url: urlWith(['https:', 'file:']) }),
      memory: PackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).nullable(),
      'memory-local': PackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).nullable().optional()
    })
  }),
  server: z.object({ 'linux-x64': ServerPackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).optional(), 'linux-arm64': ServerPackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).optional() }).optional(),
  serverMemory: z.object({ 'linux-x64': PackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).optional(), 'linux-arm64': PackRefSchema.extend({ url: urlWith(['https:', 'file:']) }).optional() }).optional()
})

/** The bundled lock with a test build's packs pinned over it; the bundled lock alone when there is no test build. */
export function lockWithTestBuild(lock: unknown, build: EngineTestBuild | null): EngineLock {
  if (!build) return parseLock(lock)
  const r = TestLockSchema.safeParse({ ...(lock as object), packs: { 'darwin-arm64': build.packs }, ...(build.server ? { server: build.server } : {}), ...(build.serverMemory ? { serverMemory: build.serverMemory } : {}) })
  if (!r.success) throw new LocalizedError('engine.lockInvalid')
  return r.data
}

/** The pinned versions: the bundled `app/engine.lock.json` (inlined at build time; a test build's packs over it), or
 * `file` when given. */
export function loadLock(file?: string): EngineLock {
  if (file === undefined) return lockWithTestBuild(bundledLock, ENGINE_TEST_BUILD)
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new LocalizedError('engine.lockInvalid')
  }
  return parseLock(raw)
}

/** The sha256 of a placeholder pin (scripts/engine/pack-ref.mjs): the release fills it in; until then it is unpinned. */
export const PLACEHOLDER_SHA256 = '0'.repeat(64)

/** The pack of `kind` for this platform; null off macOS arm64, when no pack is pinned, or for a placeholder pin. */
export function packFor(
  lock: EngineLock,
  kind: PackKind,
  platform: string = process.platform,
  arch: string = process.arch
): PackRef | null {
  if (platform !== 'darwin' || arch !== 'arm64') return null
  const ref = lock.packs['darwin-arm64']?.[kind] ?? null
  return ref && ref.sha256 !== PLACEHOLDER_SHA256 ? ref : null
}

/** The pinned server pack for a VPS of `arch` (preflight's `x64` / `arm64`); null when none is pinned or a placeholder. */
export function serverPackFor(lock: EngineLock, arch: 'x64' | 'arm64'): ServerPackRef | null {
  const ref = lock.server?.[arch === 'x64' ? 'linux-x64' : 'linux-arm64'] ?? null
  return ref && ref.sha256 !== PLACEHOLDER_SHA256 ? ref : null
}

/** The pinned Linux Hindsight pack for a VPS of `arch`; null when none is pinned (the VPS cannot run Hindsight then). */
export function serverMemoryPackFor(lock: EngineLock, arch: 'x64' | 'arm64'): PackRef | null {
  const ref = lock.serverMemory?.[arch === 'x64' ? 'linux-x64' : 'linux-arm64'] ?? null
  return ref && ref.sha256 !== PLACEHOLDER_SHA256 ? ref : null
}
