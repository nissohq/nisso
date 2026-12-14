import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { APP_NAMES } from '../../shared/coexist'

/**
 * Picked chat files are kept on this machine until the message goes out; `file.attach` then hands the
 * gateway the path (or, if it cannot see it, the bytes as a data URL). The dashboard's
 * /api/chat/file-upload only exists on the browser webapp surface, so it is not used.
 */
export const STAGING_DIR = join(tmpdir(), APP_NAMES.uploadsDir)
/** Same cap as the gateway's inline attachments. */
export const MAX_STAGED_BYTES = 16 * 1024 * 1024
const KEEP_MS = 24 * 3600_000

export function safeName(name: string): string {
  const base = basename(String(name || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f/:]/g, '-').trim()
  return (base && base !== '.' && base !== '..' ? base : 'attachment').slice(0, 120)
}

export async function stageFile(bytes: Uint8Array, name: string, dir = STAGING_DIR): Promise<{ path: string; size: number }> {
  if (bytes.byteLength === 0) throw new LocalizedError('common.emptyFile')
  if (bytes.byteLength > MAX_STAGED_BYTES) throw new LocalizedError('chat.tooLargeFile', { mb: MAX_STAGED_BYTES / 1024 / 1024 })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  void prune(dir)
  const path = join(dir, `${randomBytes(6).toString('hex')}-${safeName(name)}`)
  await writeFile(path, bytes, { mode: 0o600 })
  return { path, size: bytes.byteLength }
}

/** Forget staged files older than a day (sent or abandoned). */
async function prune(dir: string): Promise<void> {
  try {
    const now = Date.now()
    for (const f of await readdir(dir)) {
      const p = join(dir, f)
      const s = await stat(p).catch(() => null)
      if (s && now - s.mtimeMs > KEEP_MS) await rm(p, { force: true })
    }
  } catch {
    /* best effort */
  }
}

/** The staged file's original name (without the random prefix). */
export const originalName = (path: string): string => basename(path).replace(/^[0-9a-f]{12}-/, '')

const MIME: Record<string, string> = {
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', html: 'text/html'
}
export function dataUrl(bytes: Uint8Array, name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return `data:${MIME[ext] ?? 'application/octet-stream'};base64,${Buffer.from(bytes).toString('base64')}`
}
