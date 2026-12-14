// A pinned pack's ref (id, url, sha256, size) read from the pack file itself, shared by the release pinning
// (pin-packs.mjs) and the coexistence test build (test-build.mjs).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'

/** Every pack kind the lock pins per platform (src/main/engine/lock.ts). */
export const PACK_KINDS = ['core', 'memory', 'memory-local']

/** The sha256 of a placeholder pin in engine.lock.json: the release process replaces it; the app treats it as unpinned. */
export const PLACEHOLDER_SHA256 = '0'.repeat(64)

/** The placeholder pins of a lock (engine.lock.json, bump.mjs): the right shape for every kind, filled in by the release
 * (pin-packs.mjs). The id carries the engine tag; the url host is reserved (.invalid), so nothing is ever fetched. */
export function placeholderPacks(engineTag) {
  const v = String(engineTag).replace(/^v/, '').replace(/[^0-9A-Za-z.+-]/g, '')
  const ref = (kind) => ({ id: `e-${v}-${kind}-unpinned`, url: `https://engine-packs.invalid/engine-darwin-arm64-${kind}.tar.xz`, sha256: PLACEHOLDER_SHA256, size: 1 })
  return { 'darwin-arm64': Object.fromEntries(PACK_KINDS.map((k) => [k, ref(k)])) }
}

/** A pin the release process has not filled in yet. */
export const isPlaceholderRef = (ref) => !ref || ref.sha256 === PLACEHOLDER_SHA256

/** The pack file build-pack.sh writes for `kind` in `dir`. */
export const packFile = (dir, kind) => join(dir, `engine-darwin-arm64-${kind}.tar.xz`)

/** The id from the pack's own pack.json (inside the archive). */
export const packIdOf = (file) => JSON.parse(execFileSync('tar', ['-xJOf', file, './pack.json'], { maxBuffer: 1 << 20 }).toString()).id

/** The file's sha256, streamed in 4 MiB reads (packs are up to a few GB). */
export function sha256File(file) {
  const h = createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(4 << 20)
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

/**
 * The ref of `kind`'s pack in `dir`, or null when the pack file is not there. sha256 and size come from the file; a
 * `.sha256` sidecar (build-pack.sh writes one) must agree. `url(file)` is where the app downloads it from.
 */
export function packRefFromDir(dir, kind, url, packId = packIdOf) {
  const file = packFile(dir, kind)
  let st
  try {
    st = fs.lstatSync(file)
  } catch {
    return null
  }
  // A symlinked (or non-regular) pack file is refused: the pin must describe the file that sits in the dir.
  if (!st.isFile()) throw new Error(`${kind}: ${file} is not a regular file (symlink?)`)
  const sha256 = sha256File(file)
  const side = `${file}.sha256`
  let sideSt = null
  try {
    sideSt = fs.lstatSync(side)
  } catch {
    /* no sidecar */
  }
  if (sideSt && !sideSt.isFile()) throw new Error(`${kind}: ${side} is not a regular file (symlink?)`)
  if (sideSt) {
    const want = fs.readFileSync(side, 'utf8').trim().split(/\s+/)[0]
    if (want !== sha256) throw new Error(`${kind}: ${side} does not match the pack (${want} != ${sha256})`)
  }
  const id = packId(file)
  if (typeof id !== 'string' || !/^e-[0-9A-Za-z.+-]{1,60}$/.test(id)) throw new Error(`${kind}: bad pack id in pack.json: ${id}`)
  return { id, url: url(file), sha256, size: st.size }
}
