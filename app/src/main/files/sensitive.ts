import { basename, extname, resolve, sep } from 'node:path'
import { encodeError } from '../../shared/i18n/errors'
import { currentEngine } from '../engine/current'

export const SENSITIVE_MESSAGE = encodeError('files.sensitive')

// APFS is case-insensitive and Unicode-normalizing: compare lowercase NFC.
const fold = (s: string): string => s.normalize('NFC').toLowerCase()

function under(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir + sep)
}

/** True for a path in (or being) one of the dirs. */
export function underAny(absPath: string, dirs: readonly string[]): boolean {
  const p = fold(resolve(absPath))
  return dirs.some((d) => d !== '' && under(p, fold(resolve(d))))
}

const HOME_DIRS = [
  ['.ssh'], ['.aws'], ['.gnupg'], ['.kube'], ['.config', 'gh'], ['Library', 'Keychains'],
  ['.hermes', 'secrets'], ['.hermes', 'vault'], ['.config', 'gcloud'], ['.config', 'nisso'], ['.azure']
]
const HOME_FILES = [
  ['.netrc'], ['.npmrc'], ['.pypirc'], ['.docker', 'config.json'], ['.hermes', 'auth.json'],
  ['.terraform.d', 'credentials.tfrc.json'], ['.pgpass']
]
const KEY_EXT = ['.pem', '.p12', '.pfx', '.keystore', '.key', '.p8', '.ppk', '.kdbx']
const HISTORY = new Set(['.zsh_history', '.bash_history'])

/**
 * Paths the main process never reads or opens (secrets, keys, env files, shell histories), plus
 * everything under `extraDirs` (main passes the app's own userData: tokens, state, prefs).
 */
export function isSensitive(absPath: string, home: string, extraDirs: readonly string[] = []): boolean {
  const p = fold(resolve(absPath))
  const h = resolve(home)
  const name = basename(p)
  if (name.startsWith('.env')) return true
  if (name === '.git-credentials') return true
  if (HISTORY.has(name)) return true
  if (/^id_(rsa|dsa|ed25519|ecdsa)/.test(name)) return true
  const ext = extname(name)
  if (KEY_EXT.includes(ext)) return true
  if (ext === '.json' && name.includes('key')) return true
  for (const d of HOME_DIRS) if (under(p, fold(resolve(h, ...d)))) return true
  for (const f of HOME_FILES) if (p === fold(resolve(h, ...f))) return true
  if (underAny(absPath, extraDirs)) return true
  // Built-in mode: the engine's own home holds the same secrets as the real one.
  const e = currentEngine()
  if (e.mode === 'builtin') {
    const eh = resolve(e.home())
    if (p === fold(resolve(eh, 'auth.json')) || under(p, fold(resolve(eh, 'secrets'))) || under(p, fold(resolve(eh, 'vault')))) return true
    if (profileAuth(p, fold(resolve(eh, 'profiles')) + sep)) return true
  }
  return profileAuth(p, fold(resolve(h, '.hermes', 'profiles')) + sep)
}

/** `<profiles>/<name>/auth.json`. */
function profileAuth(p: string, profiles: string): boolean {
  if (!p.startsWith(profiles)) return false
  const rest = p.slice(profiles.length).split(sep)
  return rest.length === 2 && rest[1] === 'auth.json'
}
