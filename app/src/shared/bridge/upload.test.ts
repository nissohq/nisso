// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeError } from '../i18n/errors'
import { MAX_UPLOAD, UPLOAD_PIECE } from '../mobile'
import { createBridgeClient } from './client'
import { createDeviceAuth } from './device-auth'
import type { UploadSource } from './upload'

const MB = 1024 * 1024
type Reply = { status: number; body?: unknown } | 'broken' | 'silent'
type Call = { method: string; path: string; body?: Uint8Array; json?: any; init: RequestInit }

/** A machine that takes files as `/api/upload` does; `first` may answer in its place. */
class Machine {
  calls: Call[] = []
  files = new Map<string, { name: string; size: number; data: Uint8Array[]; at: number }>()
  dropped: string[] = []
  first: (c: Call, n: number) => Reply | undefined | Promise<Reply | undefined> = () => undefined
  private n = 0

  fetch = vi.fn(async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = url.replace('https://mac.ts.net:8443', '')
    const raw = init.body
    const c: Call = { method: init.method ?? 'GET', path, init, ...(raw instanceof Uint8Array ? { body: raw } : typeof raw === 'string' ? { json: JSON.parse(raw) } : {}) }
    this.calls.push(c)
    const r = (await this.first(c, this.calls.length)) ?? this.answer(c)
    if (r === 'broken') throw new TypeError('Load failed')
    if (r === 'silent') return new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new DOMException('', 'AbortError'))))
    return { ok: r.status < 400, status: r.status, json: async () => r.body } as Response
  })

  /** Keeps `share` of a piece, as when it breaks off. */
  take(c: Call, share = 1): Reply {
    const f = this.files.get(c.path.split('/')[3].split('?')[0])
    if (!f) return { status: 404, body: { error: 'Not found' } }
    if (Number(/at=(\d+)/.exec(c.path)![1]) !== f.at) return { status: 409, body: { at: f.at } }
    const part = c.body!.slice(0, Math.floor(c.body!.length * share))
    f.data.push(part)
    f.at += part.length
    return { status: 200, body: this.where(c.path) }
  }
  where(path: string): { at: number; path?: string } {
    const id = path.split('/')[3].split('?')[0]
    const f = this.files.get(id)!
    return { at: f.at, ...(f.at === f.size ? { path: `/staged/${id}-${f.name}` } : {}) }
  }
  answer(c: Call): Reply {
    if (c.path.startsWith('/api/rpc/')) return { status: 200, body: { ok: true, value: { path: '/staged/whole', size: 1 } } }
    if (c.method === 'POST') {
      const id = `id${++this.n}`
      this.files.set(id, { ...c.json, data: [], at: 0 })
      return { status: 200, body: { id, at: 0 } }
    }
    const id = c.path.split('/')[3].split('?')[0]
    if (c.method === 'DELETE') {
      this.dropped.push(id)
      return this.files.delete(id) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'Not found' } }
    }
    if (c.method === 'PUT') return this.take(c)
    return this.files.has(id) ? { status: 200, body: this.where(c.path) } : { status: 404, body: { error: 'Not found' } }
  }
  data = (id: string): Uint8Array => Buffer.concat(this.files.get(id)!.data)
  list = (): string[] => this.calls.map((c) => `${c.method} ${c.path}`)
  of = (method: string): Call[] => this.calls.filter((c) => c.method === method)
}

let machine: Machine
let token: string | null
let source: (f: File) => UploadSource
const onUnauthorized = vi.fn()
const make = (over: object = {}) =>
  createBridgeClient({
    base: 'https://mac.ts.net:8443',
    storage: { getItem: () => token, setItem: () => undefined, removeItem: () => (token = null) },
    fetch: machine.fetch as unknown as typeof fetch,
    WebSocket: class {} as unknown as typeof WebSocket,
    client: { openExternal: vi.fn(), copyText: vi.fn(), readFile: (f) => source(f) },
    onUnauthorized,
    ...over
  })
let client: ReturnType<typeof make>

/** A file that is never there whole: what is in it follows from the place. */
function film(size: number, name = 'film.mov'): { file: File; bytes: () => Uint8Array; slices: [number, number][] } {
  const at = (from: number, to: number): Uint8Array => Uint8Array.from({ length: to - from }, (_, i) => ((from + i) * 7 + ((from + i) >> 12)) & 255)
  const slices: [number, number][] = []
  source = () => ({ name, size, slice: async (from, to) => (slices.push([from, to]), at(from, to)) })
  return { file: { name, size } as File, bytes: () => at(0, size), slices }
}
function send(file: File) {
  const shares: number[] = []
  let stop = (): void => undefined
  const done = client.api.chatUploadFile(file, 'default', { onProgress: (s) => shares.push(s), onStop: (f) => (stop = f) })
  const end: { value?: unknown; error?: string } = {}
  done.then((v) => (end.value = v), (e) => (end.error = String(e.message)))
  return { shares, stop: () => stop(), end, done }
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  machine = new Machine()
  token = 't1'
  onUnauthorized.mockReset()
  client = make()
})
afterEach(() => vi.useRealTimers())

describe('a file in pieces', () => {
  it('arrives whole, read piece by piece, and says how far it is', async () => {
    const f = film(2 * UPLOAD_PIECE + 100)
    const u = send(f.file)
    await pass(0)
    expect(u.end.value).toEqual({ path: '/staged/id1-film.mov', size: f.file.size })
    expect(machine.calls[0].json).toEqual({ name: 'film.mov', size: f.file.size })
    expect(machine.list()).toEqual(['POST /api/upload', 'PUT /api/upload/id1?at=0', `PUT /api/upload/id1?at=${UPLOAD_PIECE}`, `PUT /api/upload/id1?at=${2 * UPLOAD_PIECE}`])
    expect((machine.calls[1].init.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream')
    expect(Buffer.compare(machine.data('id1'), f.bytes())).toBe(0)
    expect(f.slices.every(([from, to]) => to - from <= UPLOAD_PIECE)).toBe(true)
    expect(u.shares[0]).toBe(0)
    expect(u.shares.at(-1)).toBe(1)
    expect(u.shares).toEqual([...u.shares].sort((a, b) => a - b))
  })

  it('a small one says nothing of its progress', async () => {
    const u = send(film(100).file)
    await pass(0)
    expect(u.end.value).toBeDefined()
    expect(u.shares).toEqual([])
  })

  it('one after the other', async () => {
    let go = (): void => undefined
    machine.first = (c) => (c.path === '/api/upload/id1?at=0' ? new Promise((r) => (go = () => r(undefined))) : undefined)
    const a = send(film(10, 'a').file)
    const b = send(film(10, 'b').file)
    await pass(0)
    expect(machine.of('POST')).toHaveLength(1)
    go()
    await pass(0)
    expect([a.end.value, b.end.value]).toEqual([expect.anything(), expect.anything()])
  })

  it('one that waits for its turn can be stopped at once, and is never announced', async () => {
    machine.first = (c) => (c.method === 'PUT' ? 'silent' : undefined)
    send(film(10, 'a').file)
    const b = send(film(10, 'b').file)
    await pass(0)
    b.stop()
    await pass(0)
    expect(b.end.error).toBeDefined()
    expect(machine.of('POST')).toHaveLength(1)
  })
})

describe('a break', () => {
  it('waits 1, 2, 5, 10 s and then every 15 s, asks how far it is, and goes on from there', async () => {
    const f = film(UPLOAD_PIECE + 100)
    let down = false
    const tries: number[] = []
    machine.first = (c) => {
      if (c.method === 'PUT' && c.path.endsWith('at=0')) {
        machine.take(c, 0.5)
        down = true
      }
      if (down) tries.push(Date.now())
      return down ? 'broken' : undefined
    }
    const u = send(f.file)
    await pass(0)
    const from = Date.now()
    await pass(63_000)
    expect(tries.map((t) => (t - from) / 1000)).toEqual([0, 1, 3, 8, 18, 33, 48, 63])
    down = false
    await pass(15_000)
    expect(u.end.value).toMatchObject({ size: f.file.size })
    expect(Buffer.compare(machine.data('id1'), f.bytes())).toBe(0)
    expect(machine.list()).toContain(`PUT /api/upload/id1?at=${UPLOAD_PIECE / 2}`)
  })

  it('the waits begin anew once it got further', async () => {
    let n = 0
    const f = film(3 * UPLOAD_PIECE)
    machine.first = (c) => (c.method === 'PUT' && ++n % 2 ? 'broken' : undefined)
    const u = send(f.file)
    await pass(3500)
    expect(u.end.value).toBeDefined()
  })

  it('after 30 minutes without getting further it says that the machine is not reached', async () => {
    const u = send(film(100).file)
    machine.first = (c) => (c.method === 'PUT' ? 'broken' : undefined)
    await pass(29 * 60_000)
    expect(u.end).toEqual({})
    await pass(2 * 60_000)
    expect(u.end.error).toBe(encodeError('mobile.macOffline'))
    expect(machine.dropped).toEqual(['id1'])
  })

  it('a page that slept for hours tries again before it gives up', async () => {
    const f = film(100)
    let down = true
    machine.first = (c) => (down && c.method !== 'POST' ? 'broken' : undefined)
    const u = send(f.file)
    await pass(0)
    vi.setSystemTime(Date.now() + 5 * 3600_000)
    await pass(8000)
    expect(u.end).toEqual({})
    down = false
    await pass(15_000)
    expect(u.end.value).toBeDefined()
  })

  it('a connection that went silent is given up, and the rest comes from where the machine is', async () => {
    let silent = true
    machine.first = (c) => {
      if (c.method !== 'PUT' || !silent) return undefined
      silent = false
      machine.take(c, 0.25)
      return 'silent'
    }
    const f = film(1000)
    const u = send(f.file)
    await pass(122_000)
    expect(u.end.value).toBeDefined()
    expect(Buffer.compare(machine.data('id1'), f.bytes())).toBe(0)
  })

  it.each([502, 503, 504])('%i from what stands in front of the machine is a break too', async (status) => {
    let n = 0
    machine.first = (c) => (c.method !== 'POST' && ++n < 3 ? { status, body: { error: encodeError('homebase.homeUnreachable') } } : undefined)
    const u = send(film(100).file)
    await pass(5000)
    expect(u.end.value).toBeDefined()
  })

  it('409: waits, then goes on from where the machine says, also when that is the same place', async () => {
    let busy = 2
    machine.first = (c) => (c.method === 'PUT' && busy-- > 0 ? { status: 409, body: { at: 0 } } : undefined)
    const f = film(100)
    const u = send(f.file)
    await pass(0)
    expect(machine.of('PUT')).toHaveLength(1)
    await pass(1000)
    expect(machine.of('PUT')).toHaveLength(2)
    await pass(2000)
    expect(u.end.value).toBeDefined()
    expect(Buffer.compare(machine.data('id1'), f.bytes())).toBe(0)
  })

  it('an answer that breaks off is one that was lost', async () => {
    let once = true
    machine.first = (c) => (c.method === 'PUT' && once ? ((once = false), machine.take(c, 0.5), { status: 200, body: null }) : undefined)
    const u = send(film(100).file)
    await pass(1000)
    expect(u.end.value).toBeDefined()
  })

  it('the last answer gets lost: the file is there all the same, and nothing is sent twice', async () => {
    machine.first = (c) => (c.method === 'PUT' ? (machine.take(c), 'broken') : undefined)
    const u = send(film(100).file)
    await pass(1000)
    expect(u.end.value).toEqual({ path: '/staged/id1-film.mov', size: 100 })
    expect(machine.of('PUT')).toHaveLength(1)
  })

  it('the machine was started again: it begins again', async () => {
    const f = film(2 * UPLOAD_PIECE)
    let first = true
    machine.first = (c) => {
      if (!first || !c.path.endsWith(`at=${UPLOAD_PIECE}`)) return undefined
      first = false
      machine.files.clear()
      return 'broken'
    }
    const u = send(f.file)
    await pass(10_000)
    expect(u.end.value).toEqual({ path: '/staged/id2-film.mov', size: f.file.size })
    expect(Buffer.compare(machine.data('id2'), f.bytes())).toBe(0)
    expect(u.shares).toContain(0.5)
  })

  it('but not for ever', async () => {
    machine.first = (c) => (c.method === 'PUT' ? { status: 404, body: {} } : undefined)
    const u = send(film(100).file)
    await pass(5 * 60_000)
    expect(u.end.error).toBe(encodeError('mobile.macOffline'))
    expect(machine.of('POST').length).toBeLessThan(10)
  })
})

describe('signing in meanwhile', () => {
  const auth = async (revoked: () => boolean) => {
    let n = 0
    const a = createDeviceAuth({
      base: 'https://mac.ts.net:8443',
      store: { get: async () => ({ deviceId: 'd', alg: 'ed25519' as const, kind: 'phone' as const }), put: async () => {}, clear: async () => {} },
      signerFor: async () => ({ alg: 'ed25519' as const, publicKey: async () => '', sign: async () => '' }),
      fetch: (async (url: string) => {
        const status = url.endsWith('/session') && revoked() ? 401 : 200
        return { status, json: async () => (url.endsWith('/challenge') ? { nonce: 'n' } : { token: `s${++n}` }) }
      }) as unknown as typeof fetch
    })
    await a.load()
    return a
  }
  it('a session that ran out is renewed, and the same piece comes again', async () => {
    client = make({ auth: await auth(() => false) })
    let once = true
    machine.first = (c) => (c.method === 'PUT' && once ? ((once = false), { status: 401, body: {} }) : undefined)
    const f = film(100)
    const u = send(f.file)
    await pass(0)
    expect(u.end.value).toBeDefined()
    expect(Buffer.compare(machine.data('id1'), f.bytes())).toBe(0)
    expect(machine.of('PUT').map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual(['Bearer s1', 'Bearer s2'])
  })

  it('revoked: it stops at once', async () => {
    let revoked = false
    client = make({ auth: await auth(() => revoked) })
    machine.first = (c) => (c.method === 'PUT' ? ((revoked = true), { status: 401, body: {} }) : undefined)
    const u = send(film(100).file)
    await pass(0)
    expect(u.end.error).toBe(encodeError('mobile.notPaired'))
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    await pass(3600_000)
    expect(machine.calls).toHaveLength(2)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })
})

describe('stopping', () => {
  it('in the middle of a piece: the request is ended, and the machine is told', async () => {
    machine.first = (c) => (c.method === 'PUT' ? 'silent' : undefined)
    const u = send(film(100).file)
    await pass(0)
    u.stop()
    await pass(0)
    expect(u.end.error).toBeDefined()
    expect(machine.of('PUT')[0].init.signal!.aborted).toBe(true)
    expect(machine.dropped).toEqual(['id1'])
    // Also when the page is being closed.
    expect(machine.of('DELETE')[0].init.keepalive).toBe(true)
    await pass(3600_000)
    expect(machine.of('PUT')).toHaveLength(1)
  })

  it('while it waits for the connection: the machine is told as soon as it is there', async () => {
    let down = false
    machine.first = (c) => {
      if (c.method === 'PUT') down = true
      return down ? 'broken' : undefined
    }
    const u = send(film(100).file)
    await pass(5000)
    u.stop()
    await pass(0)
    expect(u.end.error).toBeDefined()
    down = false
    await pass(20_000)
    expect(machine.dropped).toEqual(['id1'])
  })

  it('before the machine gave it an id: what it began is deleted all the same', async () => {
    let go = (): void => undefined
    machine.first = (c) => (c.method === 'POST' ? new Promise((r) => (go = () => r(undefined))) : undefined)
    const u = send(film(100).file)
    await pass(0)
    u.stop()
    await pass(0)
    expect(u.end.error).toBeDefined()
    go()
    await pass(0)
    expect(machine.dropped).toEqual(['id1'])
    expect(machine.of('PUT')).toHaveLength(0)
  })

  it('a finished file is taken back by its path; one that is not from here is nothing', async () => {
    const u = send(film(100).file)
    await pass(0)
    await client.api.chatForgetFile((u.end.value as { path: string }).path)
    await client.api.chatForgetFile('/etc/passwd')
    expect(machine.dropped).toEqual(['id1'])
    expect(machine.calls).toHaveLength(3)
  })
})

describe('what is refused', () => {
  it('too big: before anything is sent or read', async () => {
    const f = film(MAX_UPLOAD + 1)
    const u = send(f.file)
    await pass(0)
    expect(u.end.error).toBe(encodeError('chat.fileOver', { gb: 2 }))
    expect([machine.calls.length, f.slices.length]).toEqual([0, 0])
  })

  it.each([
    ['no room', 507, encodeError('chat.noRoomFile', { gb: 5 })],
    ['too many waiting', 429, encodeError('chat.tooMuchWaiting')]
  ])('%s, at the start or later: the sentence of the machine, at once', async (_what, status, error) => {
    machine.first = (c) => (c.method === 'POST' ? { status, body: { error } } : undefined)
    const a = send(film(100).file)
    await pass(0)
    expect(a.end.error).toBe(error)
    machine.first = (c) => (c.method === 'PUT' ? { status, body: { error } } : undefined)
    const b = send(film(100).file)
    await pass(0)
    expect(b.end.error).toBe(error)
    expect(machine.dropped).toEqual(['id1'])
  })

  it('too many requests is only a pause', async () => {
    let n = 0
    machine.first = (c) => (c.method === 'PUT' && n++ < 1 ? { status: 429, body: { error: encodeError('mobile.tooManyRequests') } } : undefined)
    const u = send(film(100).file)
    await pass(1000)
    expect(u.end.value).toBeDefined()
  })

  it('a machine that does not know the calls: up to 16 MB as before, above that a sentence', async () => {
    machine.first = (c) => (c.path === '/api/upload' ? { status: 404, body: { error: 'Not found' } } : undefined)
    const small = send(film(3 * MB, 'a.mov').file)
    await pass(0)
    expect(small.end.value).toEqual({ path: '/staged/whole', size: 1 })
    expect(machine.calls.at(-1)!.path).toBe('/api/rpc/chatUpload')
    expect(machine.calls.at(-1)!.json.args.slice(1)).toEqual(['a.mov', 'default'])
    const f = film(16 * MB + 1)
    const big = send(f.file)
    await pass(0)
    expect(big.end.error).toBe(encodeError('chat.tooLargeFile', { mb: 16 }))
    expect(f.slices).toEqual([])
  })
})

describe('a file that goes away or changes meanwhile', () => {
  const broken = (slice: UploadSource['slice'], size = 100) => {
    source = () => ({ name: 'a', size, slice })
    return { name: 'a', size } as File
  }
  it('cannot be read any more: a sentence, not a wait for the connection; the machine is told', async () => {
    const u = send(broken(() => Promise.reject(new DOMException('', 'NotReadableError'))))
    await pass(0)
    expect(u.end.error).toBe(encodeError('chat.fileUnreadable'))
    expect(machine.dropped).toEqual(['id1'])
  })

  it('never answers: a sentence after a minute', async () => {
    const u = send(broken(() => new Promise(() => {})))
    await pass(61_000)
    expect(u.end.error).toBe(encodeError('chat.fileUnreadable'))
  })

  it('became shorter', async () => {
    const u = send(broken(async () => new Uint8Array(99)))
    await pass(0)
    expect(u.end.error).toBe(encodeError('chat.fileChanged'))
    expect(machine.of('PUT')).toHaveLength(0)
  })
})
