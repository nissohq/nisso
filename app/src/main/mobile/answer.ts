// How an answer of the bridge leaves: the page's files compressed, and what is large in pieces where strangers can ask.
import fs from 'node:fs'
import type http from 'node:http'
import { pipeline, Readable, Transform } from 'node:stream'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

const PIECE = 64 * 1024
/** 12 MB a second, which is more than the way through Funnel gives. */
const PIECE_MS = 5

const paced = new WeakSet<http.ServerResponse>()
/**
 * This answer goes out in pieces with a little time between them. macOS gives a connection the more buffers the faster it
 * is filled: an answer that nobody reads then holds 0.54 MB of them at most, and up to 3.7 MB when written as fast as it goes.
 */
export const pace = (res: http.ServerResponse): void => void paced.add(res)

function* pieces(b: Buffer): Generator<Buffer> {
  for (let i = 0; i < b.length; i += PIECE) yield b.subarray(i, i + PIECE)
}

/** Sends the body, after the head. A source that fails cuts the answer off; one whose reader has gone is closed. */
export function deliver(res: http.ServerResponse, body: Buffer | Readable): void {
  const slowly = paced.has(res)
  if (Buffer.isBuffer(body)) {
    if (!slowly || body.length <= PIECE) return void res.end(body)
    body = Readable.from(pieces(body))
  }
  const done = (): void => undefined
  // For those of the pipeline, beside the few of whoever waits for the end of this answer.
  res.setMaxListeners(res.getMaxListeners() + 10)
  if (!slowly) return void pipeline(body, res, done)
  const gap = new Transform({ transform: (piece, _enc, next) => void setTimeout(next, PIECE_MS, null, piece) })
  pipeline(body, gap, res, done)
}

const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.map'])
export const isText = (ext: string): boolean => TEXT.has(ext)

export type Encoding = 'br' | 'gzip'

/** The best one that the client takes, or null: as it is. */
export function encodingFor(req: http.IncomingMessage): Encoding | null {
  const takes = new Set<string>()
  for (const part of String(req.headers['accept-encoding'] ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim())
    if (!params.some((x) => /^q=0(\.0*)?$/.test(x))) takes.add(name)
  }
  return takes.has('br') ? 'br' : takes.has('gzip') ? 'gzip' : null
}

/** What each file of the build is compressed, kept in memory: less than 6 MB for all of them in both ways. */
const made = new Map<string, { of: string; data: Promise<Buffer> }>()

/** Compressed once, and again when the file has changed. */
export function compressed(file: string, stat: fs.Stats, how: Encoding): Promise<Buffer> {
  const key = `${how}:${file}`
  const of = `${stat.mtimeMs}:${stat.size}`
  const had = made.get(key)
  if (had?.of === of) return had.data
  const data = fs.promises.readFile(file).then((raw) =>
    how === 'br'
      ? // 9: 10 and 11 take 35 times as long for a tenth less.
        promisify<zlib.InputType, zlib.BrotliOptions, Buffer>(zlib.brotliCompress)(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      : promisify<zlib.InputType, zlib.ZlibOptions, Buffer>(zlib.gzip)(raw, { level: 9 })
  )
  made.set(key, { of, data })
  data.catch(() => made.get(key)?.data === data && made.delete(key))
  return data
}
