// The coexistence TEST build's engine overrides (never in a normal build). A build made with the env var
// ENGINE_TEST_BUILD=<json file> (scripts/engine/test-build.mjs writes one) inlines, through the electron-vite
// `define` __ENGINE_TEST_BUILD__:
// - the DEV engine public key, so a pack signed with the dev key verifies;
// - pinned packs at file:// urls (a local kit folder) instead of the GitHub release urls;
// - the packs to install on their own at start (no wizard: the headless coexistence check).
// Without the env var the define is `null` (electron.vite.config.ts, vite.server.config.ts). electron-builder refuses a
// signed or release build that sets it or whose built bundles carry it (electron-builder.config.cjs,
// scripts/release/test-build-scan.cjs). Tests run without the define: null.
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { PackKind } from './lock'

export interface TestPackRef {
  id: string
  url: string
  sha256: string
  size: number
}

export interface EngineTestBuild {
  /** found in a built bundle by the release guard (scripts/release/test-build-scan.cjs) */
  marker?: string
  /** SPKI PEM of the DEV ed25519 key */
  publicKey: string
  packs: { core: TestPackRef; memory: TestPackRef | null; 'memory-local'?: TestPackRef | null }
  /** The VPS packs of a local kit, over the lock's. */
  server?: Record<string, { url: string; sha256: string; size: number; coreId: string }>
  serverMemory?: Record<string, TestPackRef>
  /** installed at start when not active yet (built-in mode only) */
  autoInstall: PackKind[]
}

declare const __ENGINE_TEST_BUILD__: EngineTestBuild | null | undefined

/** The inlined overrides of a test build; null in every normal build and in tests. */
export const ENGINE_TEST_BUILD: EngineTestBuild | null = typeof __ENGINE_TEST_BUILD__ === 'undefined' ? null : __ENGINE_TEST_BUILD__

/**
 * fetch with file:// support (Node's fetch has none), for a test build's local packs: a plain read, or from the
 * `Range: bytes=N-` offset (206), as the resumable download asks. Any other url goes to `inner`.
 */
export function withFileUrls(inner: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith('file:')) return inner(input, init)
    const path = fileURLToPath(url)
    let size: number
    try {
      size = fs.statSync(path).size
    } catch {
      return new Response(null, { status: 404 })
    }
    const range = new Headers(init?.headers).get('range')
    const m = range ? /^bytes=(\d+)-$/.exec(range) : null
    const start = m ? Number(m[1]) : 0
    if (start > size) return new Response(null, { status: 416 })
    const body = Readable.toWeb(fs.createReadStream(path, { start })) as unknown as ReadableStream<Uint8Array>
    const headers: Record<string, string> = { 'content-length': String(size - start) }
    if (m) headers['content-range'] = `bytes ${start}-${size - 1}/${size}`
    return new Response(body, { status: m ? 206 : 200, headers })
  }) as typeof fetch
}

/** The fetch the engine downloads with: file:// only in a test build. */
export function engineFetch(build: EngineTestBuild | null = ENGINE_TEST_BUILD): typeof fetch {
  const plain = ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch
  return build ? withFileUrls(plain) : plain
}

/** The packs a test build installs at start: its autoInstall kinds that are not active yet (built-in mode only). */
export function autoInstallKinds(
  build: EngineTestBuild | null,
  mode: string,
  active: { core: string | null; memory: string | null; memoryLocal?: string | null }
): PackKind[] {
  if (!build || mode !== 'builtin') return []
  return build.autoInstall.filter((k) =>
    k === 'memory' ? build.packs.memory !== null && !active.memory : k === 'memory-local' ? !!build.packs['memory-local'] && !active.memoryLocal : !active.core
  )
}
