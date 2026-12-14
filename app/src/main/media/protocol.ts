import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
import { MEDIA_SCHEME, mediaMime } from '../../shared/media'
import { isSensitive } from '../files/sensitive'

/**
 * `nisso-media://local/<abs path>`: the chat's images, videos and audio straight from disk, so a large file needs no
 * base64 round trip and a video can seek (Range requests). Only media extensions, only regular files, never a
 * sensitive path (checked on the path as asked and on its real path). Registered on the renderer's own session only:
 * the in-app browser has its own session and cannot reach it.
 */
export const MEDIA_SCHEME_PRIVILEGES = { standard: true, secure: true, stream: true } as const

export interface MediaHandlerOptions {
  home: string
  sensitiveDirs?: () => readonly string[]
}

const text = (status: number, body: string): Response => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })

/** The absolute path a media URL names; null when it is not one of ours. */
export function mediaPathOf(url: string, home: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== `${MEDIA_SCHEME}:` || u.host !== 'local') return null
  let p: string
  try {
    p = decodeURIComponent(u.pathname)
  } catch {
    return null
  }
  if (p.includes('\0')) return null
  if (p.startsWith('/~/')) p = resolve(home, p.slice(3))
  return resolve(p)
}

/** `bytes=a-b` / `bytes=a-` / `bytes=-n` against `size`; null = no (usable) range, 'bad' = unsatisfiable. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'bad' {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return null
  let start: number
  let end: number
  if (m[1] === '') {
    const n = Number(m[2])
    if (n === 0) return 'bad'
    start = Math.max(0, size - n)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) return 'bad'
  return { start, end }
}

export function createMediaHandler(o: MediaHandlerOptions) {
  return async function handle(req: Request): Promise<Response> {
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'Method not allowed')
    const path = mediaPathOf(req.url, o.home)
    if (!path) return text(400, 'Bad request')
    const mime = mediaMime(path)
    if (!mime) return text(403, 'Not a media file')
    const extra = o.sensitiveDirs?.() ?? []
    if (isSensitive(path, o.home, extra)) return text(403, 'Forbidden')
    let real: string
    let size: number
    try {
      real = await realpath(path)
      if (isSensitive(real, o.home, extra) || !mediaMime(real)) return text(403, 'Forbidden')
      const st = await stat(real)
      if (!st.isFile()) return text(404, 'Not found')
      size = st.size
    } catch {
      return text(404, 'Not found')
    }
    const range = parseRange(req.headers.get('range'), size)
    if (range === 'bad') return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
    // An svg stays an image (no scripts run in <img>), but never as a page of its own.
    if (mime === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'"
    const { start, end } = range ?? { start: 0, end: size - 1 }
    headers['Content-Length'] = String(size === 0 ? 0 : end - start + 1)
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    const status = range ? 206 : 200
    if (req.method === 'HEAD' || size === 0) return new Response(null, { status, headers })
    const body = Readable.toWeb(createReadStream(real, { start, end })) as unknown as ReadableStream
    return new Response(body, { status, headers })
  }
}
