/** POSIX path helpers for the renderer (no node:path in the sandboxed renderer). */

export function basename(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

export function dirname(path: string): string {
  const i = path.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

function normalize(path: string): string {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return '/' + out.join('/')
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * A link or image target from a markdown file in `dir`, as an absolute path: relative paths resolve
 * against `dir`, `file:` URLs and `~` are accepted; the `#fragment` / `?query` part is dropped.
 */
export function resolvePath(dir: string, target: string): string {
  let t = target.trim()
  if (/^file:/i.test(t)) {
    try {
      return normalize(decode(new URL(t).pathname))
    } catch {
      t = t.replace(/^file:\/*/i, '/')
    }
  }
  t = decode(t.replace(/[?#].*$/, ''))
  if (t.startsWith('/') || t === '~' || t.startsWith('~/')) return t.startsWith('~') ? t : normalize(t)
  return normalize(`${dir}/${t}`)
}

/** `scheme:` of a link target, lowercase, or null for a path. Windows-style `c:` is not expected here. */
export function scheme(target: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(target.trim())
  return m ? m[1].toLowerCase() : null
}
