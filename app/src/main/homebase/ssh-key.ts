import fs from 'node:fs'
import { join } from 'node:path'
import type { Exec } from '../../core/exec'
import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The SSH key for a server the owner orders (set up by chatting): a dedicated key, made once and used again. Only the
 * public half and the path ever leave this file. An existing file is never written over: a name that is taken by
 * something we cannot use is skipped.
 */
export const VPS_KEY_NAME = 'nisso_vps_ed25519'
const MAX_NAMES = 9
const TIMEOUT_MS = 15_000

export interface VpsKey {
  path: string
  /** One line, `ssh-ed25519 AAAA… nisso-vps`: what the provider's form wants. */
  publicKey: string
}

export interface VpsKeyDeps {
  exec: Exec
  /** The real `~/.ssh` only in the app's wiring; tests pass a temp dir. */
  dir: string
}

const nameOf = (i: number): string => (i === 1 ? VPS_KEY_NAME : `${VPS_KEY_NAME}_${i}`)
const taken = (file: string): boolean => {
  try {
    fs.lstatSync(file)
    return true
  } catch {
    return false
  }
}

/** The public half of a private key file, or null when it is not a key we can use (missing, a link, with a passphrase). */
export async function publicKeyOf(file: string, exec: Exec): Promise<string | null> {
  try {
    if (!fs.lstatSync(file).isFile()) return null
  } catch {
    return null
  }
  const r = await exec('ssh-keygen', ['-y', '-P', '', '-f', file], { timeoutMs: TIMEOUT_MS })
  const m = r.code === 0 ? /^ssh-ed25519 ([A-Za-z0-9+/]{20,200}={0,2})(?:\s|$)/.exec(r.stdout) : null
  return m ? `ssh-ed25519 ${m[1]} nisso-vps` : null
}

/** The key made earlier, if there is one. Changes nothing. */
export async function findVpsKey(d: VpsKeyDeps): Promise<VpsKey | null> {
  for (let i = 1; i <= MAX_NAMES; i++) {
    const path = join(d.dir, nameOf(i))
    const publicKey = await publicKeyOf(path, d.exec)
    if (publicKey) return { path, publicKey }
  }
  return null
}

export async function ensureVpsKey(d: VpsKeyDeps): Promise<VpsKey & { created: boolean }> {
  const old = await findVpsKey(d)
  if (old) return { ...old, created: false }
  fs.mkdirSync(d.dir, { recursive: true, mode: 0o700 })
  const tmp = fs.mkdtempSync(join(d.dir, '.nisso-key-'))
  try {
    const made = join(tmp, 'key')
    const r = await d.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'nisso-vps', '-f', made], { timeoutMs: TIMEOUT_MS })
    const publicKey = r.code === 0 ? await publicKeyOf(made, d.exec) : null
    if (!publicKey) throw new LocalizedError('homebase.setup.keyFailed')
    for (let i = 1; i <= MAX_NAMES; i++) {
      const path = join(d.dir, nameOf(i))
      if (taken(path) || taken(`${path}.pub`)) continue
      try {
        // A hard link, not a rename: it fails when the name was taken in the meantime.
        fs.linkSync(made, path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw new LocalizedError('homebase.setup.keyFailed')
      }
      try {
        fs.linkSync(`${made}.pub`, `${path}.pub`)
      } catch {
        /* the private file alone is enough; its public half is derived from it */
      }
      return { path, publicKey, created: true }
    }
    throw new LocalizedError('homebase.setup.keyFailed')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
