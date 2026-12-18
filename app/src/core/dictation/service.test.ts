// @vitest-environment node
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_PCM, type DictationState } from '../../shared/dictation'
import { failingWrites } from '../../main/engine/fixtures'
import { decodeError } from '../../shared/i18n/errors'
import { DictationService, DISK_MARGIN, type DictationDeps } from './service'
import type { Fork, PieceAnswer } from './types'

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const tone = (bytes: number): Uint8Array => new Uint8Array(Int16Array.from({ length: bytes / 2 }, (_, i) => 8000 * Math.sin(i / 5)).buffer)
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e) => decodeError(e)?.code
  )

let dir: string
let log: ReturnType<typeof vi.spyOn>
let server: http.Server
let base: string
/** What the server has, and how it answers: `cut` bytes of a longer file and then the line breaks, or `hold` bytes and then nothing more. */
let served: Record<string, Buffer>
let cut: number | null
let hold: number | null
let asked: { name: string; range?: string }[]
let pin: NonNullable<DictationDeps['pin']>
const running: DictationService[] = []

beforeEach(async () => {
  dir = join(fs.mkdtempSync(join(os.tmpdir(), 'dictation-')), 'dictation')
  served = { 'encoder.onnx': Buffer.alloc(300_000, 'e'), 'tokens.txt': Buffer.from('a 0\nb 1\n') }
  cut = hold = null
  log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  asked = []
  server = http.createServer((req, res) => {
    const name = req.url!.slice(1)
    const range = req.headers.range
    asked.push({ name, ...(range ? { range } : {}) })
    const from = range ? Number(/^bytes=(\d+)-$/.exec(range)![1]) : 0
    const body = served[name].subarray(from)
    res.writeHead(range ? 206 : 200, { 'content-length': body.length, ...(range ? { 'content-range': `bytes ${from}-${served[name].length - 1}/${served[name].length}` } : {}) })
    if (cut !== null && body.length > cut) return void res.write(body.subarray(0, cut), () => setTimeout(() => res.destroy(), 20))
    if (hold !== null) return void res.write(body.subarray(0, hold))
    res.end(body)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  pin = pinOf('m-1')
})

afterEach(async () => {
  for (const s of running.splice(0)) await s.stop()
  server.closeAllConnections()
  await new Promise((done) => server.close(done))
  fs.rmSync(join(dir, '..'), { recursive: true, force: true })
  vi.restoreAllMocks()
})

function pinOf(id: string): typeof pin {
  return { id, files: Object.entries(served).map(([name, b]) => ({ name, url: `${base}/${name}`, sha256: sha(b), size: b.length })) }
}
const total = (): number => pin.files.reduce((n, f) => n + f.size, 0)

/** The worker answers every piece with this. */
let reply: PieceAnswer
let children: number
const fork: Fork = () => {
  children++
  let message: (m: PieceAnswer) => void = () => undefined
  let exit = (): void => undefined
  return { post: () => void setImmediate(() => message(reply)), onMessage: (cb) => void (message = cb), onExit: (cb) => void (exit = cb), kill: () => exit() }
}

function service(o: Partial<DictationDeps> = {}) {
  reply = { text: 'Hello.' }
  children = 0
  const s = new DictationService({ dir, pin, platform: 'linux-x64', enoughMemory: () => true, freeDisk: () => 1e12, fork, ...o })
  running.push(s)
  const states: DictationState[] = []
  s.on('changed', (st: DictationState) => states.push(st))
  const until = (state: DictationState['state']) => vi.waitFor(() => expect(s.state().state).toBe(state), { timeout: 5000 })
  return { s, states, until }
}
const left = (): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]) : [])

describe('turning dictation on', () => {
  it('names the size while off, downloads every file and is ready', async () => {
    const { s, states, until } = service()
    await s.start()
    expect(s.state()).toEqual({ state: 'off', bytes: total() })
    expect(await s.setOn(true)).toEqual({ state: 'downloading', done: 0, bytes: total() })
    await until('ready')
    for (const f of pin.files) expect(fs.readFileSync(join(dir, 'm-1', f.name)).equals(served[f.name])).toBe(true)
    expect(states.at(-1)).toEqual({ state: 'ready' })
  })

  it('a broken download goes on where it stopped', async () => {
    const { s, until } = service()
    cut = 100_000
    await s.setOn(true)
    await until('failed')
    expect(decodeError((s.state() as { error: string }).error)?.code).toBe('dictation.downloadFailed')
    cut = null
    asked = []
    expect(await s.setOn(true)).toEqual({ state: 'downloading', done: 100_000, bytes: total() })
    await until('ready')
    expect(asked[0]).toEqual({ name: 'encoder.onnx', range: 'bytes=100000-' })
  })

  it('goes on there through a redirect to another host too, as a release file is served', async () => {
    const door = http.createServer((req, res) => void res.writeHead(302, { location: `${base}${req.url}` }).end())
    await new Promise<void>((done) => door.listen(0, '127.0.0.1', done))
    // Another port is another origin, as GitHub's storage is.
    const at = `http://127.0.0.1:${(door.address() as { port: number }).port}`
    const { s, until } = service({ pin: { ...pin, files: pin.files.map((f) => ({ ...f, url: `${at}/${f.name}` })) } })
    cut = 100_000
    await s.setOn(true)
    await until('failed')
    cut = null
    asked = []
    await s.setOn(true)
    await until('ready')
    expect(asked).toEqual([{ name: 'encoder.onnx', range: 'bytes=100000-' }, { name: 'tokens.txt' }])
    door.close()
  })

  it('the progress does not step back when only a later file is missing', async () => {
    served = { 'tokens.txt': Buffer.from('a 0\n'), 'encoder.onnx': Buffer.alloc(300_000, 'e') }
    pin = pinOf('m-1')
    const { s, until } = service()
    cut = 100_000
    await s.setOn(true)
    await until('failed')
    cut = null
    hold = 0
    asked = []
    await s.setOn(true)
    await vi.waitFor(() => expect(asked).toEqual([{ name: 'encoder.onnx', range: 'bytes=100000-' }]))
    expect(s.state()).toEqual({ state: 'downloading', done: 100_004, bytes: total() })
  })

  it('a line that breaks once is tried again by itself', async () => {
    const { s, until } = service({ retry: { attempts: 3, delayMs: () => 100 } })
    cut = 100_000
    await s.setOn(true)
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    cut = null
    await until('ready')
    expect(asked[1]).toEqual({ name: 'encoder.onnx', range: 'bytes=100000-' })
  })

  it('a wrong sha256 is deleted and reported', async () => {
    const good = served['encoder.onnx']
    served['encoder.onnx'] = Buffer.alloc(good.length, 'x')
    const { s, until } = service()
    await s.setOn(true)
    await until('failed')
    expect(decodeError((s.state() as { error: string }).error)?.code).toBe('dictation.badDownload')
    expect(left().filter((f) => f.includes('encoder'))).toEqual([])
    served['encoder.onnx'] = good
    await s.setOn(true)
    await until('ready')
  })

  it('too little memory or disk is said before anything is downloaded', async () => {
    const small = service({ enoughMemory: () => false })
    expect(await small.s.setOn(true)).toEqual({ state: 'cannot', why: 'memory' })
    expect(small.states).toEqual([{ state: 'cannot', why: 'memory' }])
    expect(left()).toEqual([])

    const freeDisk = vi.fn(() => total() + DISK_MARGIN - 1)
    const full = service({ freeDisk })
    expect(await full.s.setOn(true)).toEqual({ state: 'cannot', why: 'disk' })
    expect(left()).toEqual([])
    expect(asked).toEqual([])
    freeDisk.mockReturnValue(total() + DISK_MARGIN)
    await full.s.setOn(true)
    await full.until('ready')
  })

  it('what is there already needs no room on the disk a second time', async () => {
    const { s, until } = service()
    cut = 100_000
    await s.setOn(true)
    await until('failed')
    cut = null
    const again = service({ freeDisk: () => total() - 100_000 + DISK_MARGIN })
    await again.s.start()
    await again.until('ready')
  })

  it('a machine without the library, and a lock without the model, cannot', async () => {
    for (const o of [{ platform: 'darwin-x64' }, { pin: null }]) {
      const { s } = service(o)
      await s.start()
      expect(s.state()).toEqual({ state: 'cannot', why: 'system' })
      expect(await s.setOn(true)).toEqual({ state: 'cannot', why: 'system' })
    }
    expect(asked).toEqual([])
    expect(left()).toEqual([])
  })

  it('a second press does not start a second download', async () => {
    const { s } = service()
    hold = 1000
    const [a, b] = await Promise.all([s.setOn(true), s.setOn(true)])
    expect([a.state, b.state]).toEqual(['downloading', 'downloading'])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await s.setOn(true)
    await new Promise((r) => setTimeout(r, 50))
    expect(asked).toHaveLength(1)
  })

  it('the progress is pushed at most about 4 times a second', async () => {
    let now = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    served['encoder.onnx'] = Buffer.alloc(5_000_000, 'e')
    pin = pinOf('m-1')
    const { s, states, until } = service()
    hold = 1_000_000
    await s.setOn(true)
    await vi.waitFor(() => expect(s.state()).toMatchObject({ done: 1_000_000 }))
    expect(states).toEqual([{ state: 'downloading', done: 0, bytes: total() }])
    await s.setOn(false)
    states.length = 0
    hold = null
    await s.setOn(true)
    now += 250
    await until('ready')
    expect(states).toHaveLength(3)
    expect(states[1]).toEqual({ state: 'downloading', done: expect.any(Number), bytes: total() })
    expect(states[2]).toEqual({ state: 'ready' })
  })
})

describe('trouble with the disk and the switch', () => {
  const saved = (): string | null => (fs.existsSync(join(dir, 'switch.json')) ? fs.readFileSync(join(dir, 'switch.json'), 'utf8') : null)

  it('a write that fails while the server holds the line is a failed download, and no unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    failingWrites('EIO')
    hold = 1000
    const { s, until } = service()
    await s.setOn(true)
    await until('failed')
    expect(decodeError((s.state() as { error: string }).error)?.code).toBe('dictation.downloadFailed')
    await new Promise((r) => setTimeout(r, 20))
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('a disk that fills up during the download is said as such, without another try', async () => {
    failingWrites('ENOSPC')
    hold = 1000
    const { s, states, until } = service({ retry: { attempts: 3, delayMs: () => 1 } })
    await s.setOn(true)
    await until('cannot')
    expect(states.at(-1)).toEqual({ state: 'cannot', why: 'disk' })
    expect(asked).toHaveLength(1)
    // The download was asked for: the next start may go on with it, if there is room.
    expect(saved()).toBe('{"on":true}')
  })

  it('the start pushes what it found, once', async () => {
    const one = service()
    await one.s.start()
    expect(one.states).toEqual([{ state: 'off', bytes: total() }])
    hold = 1000
    await one.s.setOn(true)
    await one.s.stop()
    const two = service({ freeDisk: () => 0 })
    await two.s.start()
    expect(two.states).toEqual([{ state: 'cannot', why: 'disk' }])
    // It stays on, and can be turned off from here.
    expect(saved()).toBe('{"on":true}')
    expect(await two.s.setOn(false)).toEqual({ state: 'off', bytes: total() })
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('a press that ends in cannot leaves the switch off, and what is downloaded there for the next press', async () => {
    let room = 1e12
    let enough = true
    const { s, until } = service({ freeDisk: () => room, enoughMemory: () => enough })
    const breakOff = async () => {
      cut = 100_000
      await s.setOn(true)
      await until('failed')
      cut = null
      expect(saved()).toBe('{"on":true}')
    }
    await breakOff()
    room = 0
    expect(await s.setOn(true)).toEqual({ state: 'cannot', why: 'disk' })
    expect(saved()).toBeNull()
    room = 1e12
    await breakOff()
    enough = false
    expect(await s.setOn(true)).toEqual({ state: 'cannot', why: 'memory' })
    expect(saved()).toBeNull()
    enough = true
    expect(await s.setOn(true)).toMatchObject({ state: 'downloading', done: expect.any(Number) })
    expect(asked.at(-1)!.range).toBeDefined()
    await until('ready')
  })

  it('a press that fails pushes the state it left', async () => {
    const { s, states, until } = service()
    const write = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EACCES')
    })
    expect(await codeOf(s.setOn(true))).toBe('dictation.switchFailed')
    expect(write).toHaveBeenCalled()
    expect(states).toEqual([{ state: 'off', bytes: total() }])
    await s.setOn(true)
    await until('ready')
    states.length = 0
    // The switch cannot be removed: it is still on, and says so.
    const rm = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw new Error('EACCES')
    })
    expect(await codeOf(s.setOn(false))).toBe('dictation.switchFailed')
    expect(states).toEqual([{ state: 'ready' }])
    rm.mockRestore()
    states.length = 0
    vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EACCES'))
    expect(await codeOf(s.setOn(false))).toBe('dictation.switchFailed')
    expect(states).toEqual([{ state: 'off', bytes: total() }])
  })

  it('a .part that is whole already is never shown as off', async () => {
    fs.mkdirSync(join(dir, 'm-1'), { recursive: true })
    for (const f of pin.files) fs.writeFileSync(join(dir, 'm-1', `${f.name}.new.part`), served[f.name])
    const { s, states, until } = service()
    await s.setOn(true)
    await until('ready')
    expect(asked).toEqual([])
    expect(states.map((x) => x.state)).not.toContain('off')
  })

  it('a switch that cannot be read, or is damaged, deletes nothing; a press finds the model again', async () => {
    const one = service()
    await one.s.setOn(true)
    await one.until('ready')
    await one.s.stop()
    asked = []
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' })
    })
    const unread = service()
    await unread.s.start()
    expect(unread.s.state().state).toBe('off')
    const next = service()
    await next.s.start()
    expect(next.s.state()).toEqual({ state: 'ready' })
    for (const damaged of ['{"on', 'null', '{}']) {
      fs.writeFileSync(join(dir, 'switch.json'), damaged)
      const { s } = service()
      await s.start()
      expect(s.state().state).toBe('off')
      expect(await s.setOn(true)).toEqual({ state: 'ready' })
    }
    expect(asked).toEqual([])
    fs.writeFileSync(join(dir, 'switch.json'), '{"on":false}')
    await service().s.start()
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe('turning dictation off', () => {
  it('off leaves no file', async () => {
    const { s, until } = service()
    await s.setOn(true)
    await until('ready')
    expect(await s.setOn(false)).toEqual({ state: 'off', bytes: total() })
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('off while downloading ends the download', async () => {
    const { s, states } = service()
    hold = 1000
    await s.setOn(true)
    await vi.waitFor(() => expect(left().some((f) => f.endsWith('.part'))).toBe(true))
    expect(await s.setOn(false)).toEqual({ state: 'off', bytes: total() })
    expect(fs.existsSync(dir)).toBe(false)
    await new Promise((r) => setTimeout(r, 50))
    expect(asked).toHaveLength(1)
    expect(states.map((x) => x.state)).not.toContain('failed')
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe('after a restart', () => {
  it('the switch is as it was: on stays ready without the network, off stays off', async () => {
    const one = service()
    await one.s.setOn(true)
    await one.until('ready')
    await one.s.stop()
    asked = []
    const two = service()
    await two.s.start()
    expect(two.s.state()).toEqual({ state: 'ready' })
    await two.s.setOn(false)
    const three = service()
    await three.s.start()
    expect(three.s.state().state).toBe('off')
    expect(asked).toEqual([])
  })

  it('a quit in the middle of the download keeps what is there, and the next start goes on', async () => {
    const one = service()
    hold = 100_000
    await one.s.setOn(true)
    await vi.waitFor(() => expect(fs.statSync(join(dir, 'm-1', 'encoder.onnx.new.part')).size).toBe(100_000))
    await one.s.stop()
    hold = null
    asked = []
    const two = service()
    await two.s.start()
    await two.until('ready')
    expect(asked[0].range).toBe('bytes=100000-')
  })

  it('the same model at another address is not downloaded again', async () => {
    const one = service()
    await one.s.setOn(true)
    await one.until('ready')
    await one.s.stop()
    asked = []
    const two = service({ pin: { ...pin, files: pin.files.map((f) => ({ ...f, url: f.url.replace('127.0.0.1', 'localhost') })) } })
    await two.s.start()
    expect(two.s.state()).toEqual({ state: 'ready' })
    expect(asked).toEqual([])
  })

  it('a new pin (id) replaces the old model', async () => {
    const one = service()
    await one.s.setOn(true)
    await one.until('ready')
    await one.s.stop()
    served['encoder.onnx'] = Buffer.alloc(200_000, 'n')
    pin = pinOf('m-2')
    const two = service()
    await two.s.start()
    expect(two.s.state().state).toBe('downloading')
    await two.until('ready')
    expect(fs.existsSync(join(dir, 'm-1'))).toBe(false)
    expect(fs.readFileSync(join(dir, 'm-2', 'encoder.onnx')).equals(served['encoder.onnx'])).toBe(true)
  })
})

describe('transcribing', () => {
  const ready = async (o: Partial<DictationDeps> = {}) => {
    const x = service(o)
    await x.s.setOn(true)
    await x.until('ready')
    return x
  }

  it('gives the text', async () => {
    const { s } = await ready()
    expect(await s.transcribe(tone(32_000))).toBe('Hello.')
  })

  it('not ready: the call fails with a text of its own', async () => {
    const { s } = service()
    expect(await codeOf(s.transcribe(tone(32_000)))).toBe('dictation.notReady')
    hold = 1000
    await s.setOn(true)
    expect(await codeOf(s.transcribe(tone(32_000)))).toBe('dictation.notReady')
    expect(children).toBe(0)
  })

  it('too little memory before a call is said and starts no child; a running child needs no more', async () => {
    let enough = true
    const { s } = await ready({ enoughMemory: () => enough })
    enough = false
    expect(await codeOf(s.transcribe(tone(32_000)))).toBe('dictation.memory')
    expect(children).toBe(0)
    enough = true
    await s.transcribe(tone(32_000))
    enough = false
    expect(await s.transcribe(tone(32_000))).toBe('Hello.')
    expect(children).toBe(1)
  })

  it('what is not sound, too long, or cannot be recognised has a text of its own', async () => {
    const { s } = await ready()
    for (const bad of [undefined, 'x', new Uint8Array(3)]) expect(await codeOf(s.transcribe(bad))).toBe('dictation.failed')
    expect(await codeOf(s.transcribe(new Uint8Array(MAX_PCM + 2)))).toBe('dictation.tooLong')
    reply = { error: 'the sound could not be recognised' }
    expect(await codeOf(s.transcribe(tone(32_000)))).toBe('dictation.failed')
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('a caller that is gone ends its call, and the next one works', async () => {
    let answers = false
    const held: (() => void)[] = []
    const slow: Fork = (args) => {
      const c = fork(args)
      return { ...c, post: (m) => (answers ? c.post(m) : void held.push(() => c.post(m))) }
    }
    const { s } = await ready({ fork: slow })
    const gone = new AbortController()
    const first = s.transcribe(tone(32_000), gone.signal)
    await vi.waitFor(() => expect(held).toHaveLength(1))
    gone.abort()
    await expect(first).rejects.toThrow()
    answers = true
    const next = s.transcribe(tone(32_000), new AbortController().signal)
    held[0]()
    expect(await next).toBe('Hello.')
    expect(children).toBe(1)
    // Nothing went wrong.
    expect(log).not.toHaveBeenCalled()
  })

  it('off, and the end of the app, end a call', async () => {
    const silent: Fork = (args) => ({ ...fork(args), post: () => undefined })
    const a = await ready({ fork: silent })
    const waits = codeOf(a.s.transcribe(tone(32_000)))
    await vi.waitFor(() => expect(children).toBe(1))
    await a.s.setOn(false)
    expect(await waits).toBe('dictation.notReady')

    const b = await ready({ fork: silent })
    const call = codeOf(b.s.transcribe(tone(32_000)))
    await vi.waitFor(() => expect(children).toBe(1))
    await b.s.stop()
    expect(await call).toBe('dictation.notReady')
    expect(await codeOf(b.s.transcribe(tone(32_000)))).toBe('dictation.notReady')
  })
})
