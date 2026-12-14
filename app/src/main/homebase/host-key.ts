import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { Exec } from '../../core/exec'
import type { VpsHostKey } from '../../shared/homebase'
import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The VPS's SSH host key (spec https pairing §7.8). `ssh-keyscan` alone trusts whoever answers, and the whole install
 * (the pack, the device key, the sync key) runs over that session. So the owner compares the fingerprint once, before
 * the first command; the key is then kept in the app's own known_hosts, and another key at that address is refused.
 */
export const knownHostsFile = (userData: string): string => join(userData, 'homebase', 'known_hosts')

const HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/

/** As `ssh-keygen -lf` prints it, so the owner compares the same text. */
export const fingerprintOf = (key: string): string => `SHA256:${createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')}`

interface Deps {
  exec: Exec
  userData: string
}

const lines = (file: string): string[] => {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
  } catch {
    return []
  }
}

async function scan(host: string, d: Deps): Promise<string> {
  if (!HOST.test(host)) throw new LocalizedError('homebase.sshTarget')
  const r = await d.exec('ssh-keyscan', ['-t', 'ed25519', host])
  const key = r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((f) => f.length >= 3 && f[1] === 'ssh-ed25519' && /^[A-Za-z0-9+/]+=*$/.test(f[2]))?.[2]
  if (r.code !== 0 || !key) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) || 'host key' })
  return key
}

function knownKey(host: string, d: Pick<Deps, 'userData'>): string | null {
  for (const l of lines(knownHostsFile(d.userData))) {
    const f = l.trim().split(/\s+/)
    if (f[0] === host && f[1] === 'ssh-ed25519' && f[2]) return f[2]
  }
  return null
}

/** Remembers `key` for `host` (replacing only that host's line). */
export function rememberHostKey(host: string, key: string, d: Pick<Deps, 'userData'>): void {
  const file = knownHostsFile(d.userData)
  fs.mkdirSync(dirname(file), { recursive: true })
  const rest = lines(file).filter((l) => l.trim().split(/\s+/)[0] !== host)
  fs.writeFileSync(file, `${[...rest, `${host} ssh-ed25519 ${key}`].join('\n')}\n`, { mode: 0o600 })
}

/** What the server shows now, and whether this Mac has already accepted it. Changes nothing. */
export async function readHostKey(host: string, d: Deps): Promise<VpsHostKey> {
  const key = await scan(host, d)
  const known = knownKey(host, d)
  return { fingerprint: fingerprintOf(key), state: known === key ? 'known' : known ? 'changed' : 'new' }
}

/**
 * Before the first command: the server must show the key this Mac remembers, or exactly the one the owner has just
 * confirmed. A confirmed fingerprint always has to match, also when the server shows another key this Mac remembers.
 * ssh then checks it again on every connection (StrictHostKeyChecking against the same file).
 */
export async function trustHostKey(host: string, confirmed: string | undefined, d: Deps): Promise<string> {
  const key = await scan(host, d)
  const known = knownKey(host, d)
  const fingerprint = fingerprintOf(key)
  if (known === key && (!confirmed || confirmed === fingerprint)) return key
  if (confirmed !== fingerprint) throw new LocalizedError(known || confirmed ? 'homebase.hostKeyChanged' : 'homebase.hostKeyConfirm', { fingerprint })
  rememberHostKey(host, key, d)
  return key
}
