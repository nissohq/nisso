// @vitest-environment node
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { downloadResumable, withDownloadRetry } from './download'
import { LocalizedError } from '../../shared/i18n/errors'
import { failingWrites, fakeFetch, isolateHome } from './fixtures'

const URL_ = 'https://packs.example.invalid/core.tar'

async function codeOfAsync(p: Promise<unknown>): Promise<string | null> {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('downloadResumable', () => {
  let dir: string
  let src: Buffer
  beforeEach(() => {
    dir = join(isolateHome(), 'dl dir')
    fs.mkdirSync(dir)
    src = randomBytes(10_000)
  })
  afterEach(() => void vi.restoreAllMocks())

  it('a write error while the line is silent ends the download at once, with its cause, and is no unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    failingWrites('ENOSPC')
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(src.subarray(0, 100))) })
    const silent = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch
    const t0 = Date.now()
    const e = await downloadResumable({ url: URL_, dest: join(dir, 'core.tar'), size: src.length, fetch: silent, stallMs: 3_000 }).catch((x) => x)
    expect(decodeError(e)?.code).toBe('engine.downloadFailed')
    expect(e.cause).toMatchObject({ code: 'ENOSPC' })
    expect(Date.now() - t0).toBeLessThan(2_000)
    await new Promise((r) => setTimeout(r, 20))
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('a write error after the last byte came is a failed download too, not a finished file', async () => {
    failingWrites('EIO')
    const dest = join(dir, 'core.tar')
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: src.length, fetch: fakeFetch({ [URL_]: src }).fetch }))).toBe('engine.downloadFailed')
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('a stalled body (no bytes for stallMs) aborts with downloadFailed and keeps the .part', async () => {
    let fetchSignal: AbortSignal | null = null
    const stalling = (async (_u: unknown, init?: RequestInit) => {
      fetchSignal = init?.signal ?? null
      let sent = false
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (!sent) {
            sent = true
            ctl.enqueue(new Uint8Array(src.subarray(0, 100)))
          }
          // then never again: a stalled connection
          return new Promise(() => undefined)
        }
      }, { highWaterMark: 0 })
      return new Response(body, { status: 200, headers: { 'content-length': String(src.length) } })
    }) as unknown as typeof fetch
    const dest = join(dir, 'core.tar')
    const t0 = Date.now()
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: src.length, fetch: stalling, stallMs: 80 }))).toBe('engine.downloadFailed')
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(fs.statSync(dest + '.part').size).toBe(100)
    expect(fetchSignal!.aborted).toBe(true)
  })

  it('downloads in one go and reports progress', async () => {
    const f = fakeFetch({ [URL_]: src })
    const dest = join(dir, 'core.tar')
    const seen: [number, number][] = []
    await downloadResumable({ url: URL_, dest, size: src.length, fetch: f.fetch, onProgress: (r, t) => seen.push([r, t]) })
    expect(fs.readFileSync(dest).equals(src)).toBe(true)
    expect(seen.at(-1)).toEqual([src.length, src.length])
    expect(fs.existsSync(dest + '.part')).toBe(false)
    expect(f.calls[0].range).toBeNull()
  })

  it('resumes an interrupted download with a Range header', async () => {
    const cutAt = 4000
    const f = fakeFetch({ [URL_]: src }, { cutAfter: cutAt })
    const dest = join(dir, 'core.tar')
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: src.length, fetch: f.fetch }))).toBe('engine.downloadFailed')
    expect(fs.statSync(dest + '.part').size).toBe(cutAt)
    expect(fs.existsSync(dest)).toBe(false)
    await downloadResumable({ url: URL_, dest, size: src.length, fetch: f.fetch })
    expect(f.calls[1].range).toBe(`bytes=${cutAt}-`)
    expect(fs.readFileSync(dest).equals(src)).toBe(true)
  })

  it('restarts from zero when the server ignores Range', async () => {
    const f = fakeFetch({ [URL_]: src }, { ignoreRange: true })
    const dest = join(dir, 'core.tar')
    fs.writeFileSync(dest + '.part', src.subarray(0, 3000))
    await downloadResumable({ url: URL_, dest, size: src.length, fetch: f.fetch })
    expect(f.calls[0].range).toBe('bytes=3000-')
    expect(fs.statSync(dest).size).toBe(src.length)
    expect(fs.readFileSync(dest).equals(src)).toBe(true)
  })

  it('oversize body is refused and .part removed', async () => {
    const f = fakeFetch({ [URL_]: src })
    const dest = join(dir, 'core.tar')
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: 5000, fetch: f.fetch }))).toBe('engine.downloadSize')
    expect(fs.existsSync(dest + '.part')).toBe(false)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('an HTTP error or a short body fails and keeps the .part', async () => {
    const dest = join(dir, 'core.tar')
    const missing = fakeFetch({})
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: src.length, fetch: missing.fetch }))).toBe('engine.downloadFailed')
    const short = fakeFetch({ [URL_]: src.subarray(0, 6000) })
    expect(await codeOfAsync(downloadResumable({ url: URL_, dest, size: src.length, fetch: short.fetch }))).toBe('engine.downloadFailed')
    expect(fs.statSync(dest + '.part').size).toBe(6000)
  })

  it('a 416 deletes the .part and restarts once from zero', async () => {
    const dest = join(dir, 'core.tar')
    fs.writeFileSync(dest + '.part', Buffer.alloc(3000, 7))
    const full = fakeFetch({ [URL_]: src })
    const ranges: (string | null)[] = []
    const f = (async (u: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range')
      ranges.push(range)
      if (range) return new Response('', { status: 416 })
      return full.fetch(u, init)
    }) as typeof fetch
    await downloadResumable({ url: URL_, dest, size: src.length, fetch: f })
    expect(ranges).toEqual(['bytes=3000-', null])
    expect(fs.readFileSync(dest).equals(src)).toBe(true)
  })

  it('a second 416 fails and keeps nothing to resume', async () => {
    const dest = join(dir, 'core.tar')
    fs.writeFileSync(dest + '.part', Buffer.alloc(3000, 7))
    let n = 0
    const f = (async () => {
      n++
      return new Response('', { status: 416 })
    }) as typeof fetch
    let code: string | null = null
    try {
      await downloadResumable({ url: URL_, dest, size: src.length, fetch: f })
    } catch (e) {
      code = decodeError(e)?.code ?? null
    }
    expect(code).toBe('engine.downloadFailed')
    expect(n).toBe(2)
    expect(fs.existsSync(dest + '.part')).toBe(false)
  })

  it('a cancel (the caller\'s abort) removes the partial file', async () => {
    const f = fakeFetch({ [URL_]: src }, { chunk: 1000 })
    const dest = join(dir, 'core.tar')
    const ac = new AbortController()
    const p = downloadResumable({
      url: URL_, dest, size: src.length, fetch: f.fetch, signal: ac.signal,
      onProgress: (r) => { if (r >= 3000) ac.abort() }
    })
    expect(await codeOfAsync(p)).toBe('engine.downloadFailed')
    expect(fs.existsSync(dest + '.part')).toBe(false)
    expect(fs.existsSync(dest)).toBe(false)
    // The next try starts from zero (no Range) and completes.
    const again = fakeFetch({ [URL_]: src })
    await downloadResumable({ url: URL_, dest, size: src.length, fetch: again.fetch })
    expect(again.calls[0].range).toBeNull()
    expect(fs.readFileSync(dest).equals(src)).toBe(true)
  })
})

describe('withDownloadRetry', () => {
  const quick = { attempts: 3, delayMs: () => 1 }
  const refused = () => new LocalizedError('engine.downloadFailed')

  it('tries again after a refused connection and returns the later success', async () => {
    let calls = 0
    const r = await withDownloadRetry(async () => {
      calls++
      if (calls < 3) throw refused()
      return 'ok'
    }, quick)
    expect(r).toBe('ok')
    expect(calls).toBe(3)
  })

  it('gives up after the last attempt with the download error', async () => {
    let calls = 0
    const p = withDownloadRetry(async () => {
      calls++
      throw refused()
    }, quick)
    expect(await codeOfAsync(p)).toBe('engine.downloadFailed')
    expect(calls).toBe(3)
  })

  it('does not retry other errors, an abort, or without a policy', async () => {
    let calls = 0
    expect(await codeOfAsync(withDownloadRetry(async () => { calls++; throw new LocalizedError('engine.downloadSize') }, quick))).toBe('engine.downloadSize')
    expect(calls).toBe(1)
    calls = 0
    const ctl = new AbortController()
    ctl.abort()
    await codeOfAsync(withDownloadRetry(async () => { calls++; throw refused() }, quick, ctl.signal))
    expect(calls).toBe(1)
    calls = 0
    await codeOfAsync(withDownloadRetry(async () => { calls++; throw refused() }, undefined))
    expect(calls).toBe(1)
  })

  it('a resumed download after a dropped connection finishes the file', async () => {
    const dir = join(isolateHome(), 'retry')
    fs.mkdirSync(dir)
    const body = randomBytes(5_000)
    let n = 0
    const f = (async (_u: unknown, init?: RequestInit) => {
      n++
      if (n === 1) throw new TypeError('fetch failed: connect ECONNREFUSED')
      const range = (init?.headers as Record<string, string> | undefined)?.Range
      const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0
      return new Response(body.subarray(from), { status: from ? 206 : 200, headers: from ? { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` } : {} })
    }) as typeof fetch
    const dest = join(dir, 'p.tar')
    await withDownloadRetry(() => downloadResumable({ url: URL_, dest, size: body.length, fetch: f }), quick)
    expect(fs.readFileSync(dest).equals(body)).toBe(true)
    expect(n).toBe(2)
  })
})
