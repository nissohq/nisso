import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isSensitive } from '../files/sensitive'
import { LocalizedError, type ErrorParams } from '../../shared/i18n/errors'

export class DocsError extends LocalizedError {
  constructor(code: string, params?: ErrorParams) {
    super(code, params)
    this.name = 'DocsError'
  }
}

const fold = (s: string): string => s.normalize('NFC').toLowerCase()

/** `p` is `dir` or inside it (APFS: case-insensitive, NFC). */
export function inside(p: string, dir: string): boolean {
  const a = fold(p)
  const d = fold(dir)
  return a === d || a.startsWith(d.endsWith(sep) ? d : d + sep)
}

/** A file or folder name the user typed: one segment, no traversal, no control characters, not hidden by accident. */
export function checkName(name: unknown): string {
  const n = typeof name === 'string' ? name.normalize('NFC').trim() : ''
  if (!n) throw new DocsError('docs.nameRequired')
  if (n === '.' || n === '..' || n.includes('/') || n.includes('\\') || n.includes(':')) throw new DocsError('docs.nameChars')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(n)) throw new DocsError('docs.invalidName')
  if (n.startsWith('.')) throw new DocsError('docs.nameDot')
  if (Buffer.byteLength(n) > 255) throw new DocsError('docs.nameTooLong')
  return n
}

/** Real path of `p`, or of its nearest existing ancestor joined with the missing rest. */
export async function realish(p: string): Promise<string> {
  let cur = p
  const rest: string[] = []
  for (;;) {
    try {
      return join(await realpath(cur), ...rest.reverse())
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      const up = dirname(cur)
      if (up === cur) return p
      rest.push(basename(cur))
      cur = up
    }
  }
}

export interface RootGuard {
  /** Checked absolute path inside a root (the root itself allowed only with `allowRoot`). */
  check(path: unknown, opts?: { allowRoot?: boolean; mustExist?: boolean; noSymlink?: boolean }): Promise<string>
  roots(): Promise<string[]>
}

/**
 * Every write of the Documents page goes through this: the path must be absolute, inside one of the roots both as
 * given and after resolving symlinks (so a link cannot lead out), not sensitive, and (for the target itself) not a symlink.
 */
export function createRootGuard(getRoots: () => Promise<string[]> | string[], home: string, extraSensitive: () => readonly string[] = () => []): RootGuard {
  const roots = async (): Promise<string[]> => {
    const rs = (await getRoots()).filter((r) => typeof r === 'string' && isAbsolute(r)).map((r) => resolve(r))
    const real = await Promise.all(rs.map((r) => realpath(r).catch(() => r)))
    return [...new Set([...rs, ...real])]
  }
  async function check(path: unknown, opts: { allowRoot?: boolean; mustExist?: boolean; noSymlink?: boolean } = {}): Promise<string> {
    const raw = typeof path === 'string' ? path : ''
    if (!raw.trim() || !isAbsolute(raw) || raw.includes('\u0000')) throw new DocsError('docs.invalidPath')
    if (raw.split(/[\\/]/).includes('..')) throw new DocsError('docs.invalidPath')
    const abs = resolve(raw)
    const rs = await roots()
    const real = await realish(abs)
    const within = (p: string) => rs.some((r) => inside(p, r) && (opts.allowRoot || fold(p) !== fold(r)))
    if (!within(abs) || !within(real)) throw new DocsError('docs.outside')
    const extra = extraSensitive()
    if (isSensitive(abs, home, extra) || isSensitive(real, home, extra)) throw new DocsError('docs.sensitive')
    let st
    try {
      st = await lstat(abs)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      if (opts.mustExist) throw new DocsError('common.notFound')
    }
    if (st && opts.noSymlink !== false && st.isSymbolicLink()) throw new DocsError('docs.symlink')
    return abs
  }
  return { check, roots }
}

/** `child` relative to `root` with forward slashes ('' for the root). */
export const relPath = (root: string, child: string): string => relative(root, child).split(sep).join('/')
