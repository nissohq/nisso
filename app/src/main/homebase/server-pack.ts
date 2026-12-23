import fs from 'node:fs'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { downloadResumable } from '../engine/download'
import { fetchSignature } from '../engine/install'
import type { ServerPackRef } from '../engine/lock'
import { requireReleaseKey } from '../engine/release-key'
import { sha256File } from '../engine/verify'
import { verifyServerPack } from './add-vps'

/** `<userData>/homebase/server-pack/<sha256>/`: one dir per pinned pack, holding only the pack and its `.sig`. */
export const SERVER_PACK_DIR = 'server-pack'
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.tar\.(zst|xz)$/

/** The pack's file name: the last segment of its pinned url (`server-linux-x64.tar.zst`). */
export function serverPackFileName(ref: Pick<ServerPackRef, 'url'>): string {
  let name = ''
  try {
    name = decodeURIComponent(new URL(ref.url).pathname.split('/').pop() ?? '')
  } catch {
    name = ''
  }
  if (!FILE.test(name)) throw new LocalizedError('engine.lockInvalid')
  return name
}

export interface ServerPackOptions {
  userData: string
  ref: Pick<ServerPackRef, 'url' | 'sha256' | 'size'>
  /** The dir under `homebase/`; each kind of pack has its own (older ones in it go). */
  kind?: string
  fetch: typeof fetch
  /** The release key (`<url>.sig` is ed25519 over the pack's raw sha256, like the engine packs). */
  publicKey: string | null
  onProgress?: (received: number, total: number) => void
  signal?: AbortSignal
}

/**
 * The pinned server pack on this Mac, downloaded once (spec 30 §1: it is not in the DMG). Resumes a `.part`, checks the
 * size, the pinned sha256 and the release signature before returning; a wrong pack is deleted. The returned dir holds
 * exactly `<file>` and `<file>.sig`, because addVps pushes the whole dir to the VPS. Older pins' dirs are removed.
 */
export async function ensureServerPack(o: ServerPackOptions): Promise<{ dir: string; file: string }> {
  requireReleaseKey(o.publicKey)
  const file = serverPackFileName(o.ref)
  const root = join(o.userData, 'homebase', o.kind ?? SERVER_PACK_DIR)
  const dir = join(root, o.ref.sha256)
  const dest = join(dir, file)
  fs.mkdirSync(dir, { recursive: true })
  for (const e of fs.readdirSync(root)) if (e !== o.ref.sha256) fs.rmSync(join(root, e), { recursive: true, force: true })

  const complete = (): boolean => {
    try {
      return fs.statSync(dest).size === o.ref.size
    } catch {
      return false
    }
  }
  if (!complete()) {
    fs.rmSync(`${dest}.sig`, { force: true })
    await downloadResumable({ url: o.ref.url, dest, size: o.ref.size, fetch: o.fetch, onProgress: o.onProgress, signal: o.signal })
  }
  if (!fs.existsSync(`${dest}.sig`)) {
    const sig = await fetchSignature(o.fetch, `${o.ref.url}.sig`, o.signal)
    fs.writeFileSync(`${dest}.sig`, `${sig}\n`)
  }

  if ((await sha256File(dest)) !== o.ref.sha256) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw new LocalizedError('engine.packChecksum')
  }
  try {
    await verifyServerPack(dest, o.publicKey)
  } catch (e) {
    // The pack matches the pin; only the signature asset is suspect: fetch it again next time.
    fs.rmSync(`${dest}.sig`, { force: true })
    throw e
  }
  // Nothing else may ride along to the VPS (a stray `.part` of an interrupted earlier download, say).
  for (const e of fs.readdirSync(dir)) if (e !== file && e !== `${file}.sig`) fs.rmSync(join(dir, e), { recursive: true, force: true })
  return { dir, file }
}
