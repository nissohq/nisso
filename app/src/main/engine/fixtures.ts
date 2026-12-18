// Test support for engine tests: an isolated HOME so a forgotten os.homedir() lands in a sandbox.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, vi } from 'vitest'
import type { KillFn, SpawnFn } from './supervisor'

interface Saved {
  dir: string
  home: string | undefined
  engineHome: string | undefined
}
const saved: Saved[] = []

afterEach(() => {
  for (const s of saved.splice(0).reverse()) {
    if (s.home === undefined) delete process.env.HOME
    else process.env.HOME = s.home
    if (s.engineHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = s.engineHome
    fs.rmSync(s.dir, { recursive: true, force: true })
  }
})

/** A fresh temp HOME (realpath'd), with HERMES_HOME unset; restored and removed after the test. */
export function isolateHome(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'engine-home-')))
  saved.push({ dir, home: process.env.HOME, engineHome: process.env.HERMES_HOME })
  process.env.HOME = dir
  delete process.env.HERMES_HOME
  return dir
}

/** A userData dir with a space in its path, inside the isolated home. */
export function tempUserData(name = 'Application Support/Nisso'): string {
  const home = process.env.HOME ?? os.homedir()
  const dir = join(home, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Every file under `dir` (relative path -> sha256), plus directories (-> 'dir'); for "writes nothing" checks. */
export function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        out[r] = 'dir'
        walk(p, r)
      } else out[r] = createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    }
  }
  if (fs.existsSync(dir)) walk(dir, '')
  return out
}

/** A fixture engine home under the isolated HOME: ledger on `port`, config.yaml, Hindsight configs for default and ember. */
export function fixtureEngineHome(home: string, port = 9555): string {
  const h = join(home, '.hermes')
  fs.mkdirSync(join(h, 'hindsight'), { recursive: true })
  fs.mkdirSync(join(h, 'profiles', 'ember', 'hindsight'), { recursive: true })
  fs.writeFileSync(join(h, 'spawn-ledger.json'), JSON.stringify([{ purpose: 'dashboard', host: '127.0.0.1', port }]))
  fs.writeFileSync(join(h, 'config.yaml'), 'model: x\n')
  fs.writeFileSync(join(h, 'hindsight', 'config.json'), JSON.stringify({ api_url: 'http://127.0.0.1:8888/', bank_id: 'b' }))
  fs.writeFileSync(join(h, 'profiles', 'ember', 'hindsight', 'config.json'), JSON.stringify({ api_url: 'http://127.0.0.1:8888/', bank_id: 'e' }))
  return h
}

export interface FakeFetchCall {
  url: string
  range: string | null
  signal: AbortSignal | null
}

export interface FakeFetchOptions {
  /** Answer 200 with the whole body even when a Range header is sent. */
  ignoreRange?: boolean
  /** Error the body stream after this many bytes (once; later calls serve normally). */
  cutAfter?: number
  /** Chunk size of the served body. */
  chunk?: number
}

/** A fetch that serves in-memory files by URL and honours `Range: bytes=N-` (206), for download tests. No network. */
export function fakeFetch(files: Record<string, Buffer | string>, o: FakeFetchOptions = {}) {
  const calls: FakeFetchCall[] = []
  let cut = o.cutAfter
  const chunk = o.chunk ?? 1024
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const range = new Headers(init?.headers).get('range')
    calls.push({ url, range, signal: init?.signal ?? null })
    const file = files[url]
    if (file === undefined) return new Response('not found', { status: 404 })
    const all = Buffer.isBuffer(file) ? file : Buffer.from(file)
    const m = range && !o.ignoreRange ? /^bytes=(\d+)-$/.exec(range) : null
    const from = m ? Number(m[1]) : 0
    const body = all.subarray(from)
    const limit = cut
    cut = undefined
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (limit !== undefined && sent >= limit) {
          ctl.error(new Error('connection reset'))
          return
        }
        const end = Math.min(body.length, sent + chunk, limit ?? Infinity)
        if (sent >= body.length) {
          ctl.close()
          return
        }
        ctl.enqueue(new Uint8Array(body.subarray(sent, end)))
        sent = end
      }
    }, { highWaterMark: 0 })
    const headers: Record<string, string> = { 'content-length': String(body.length) }
    if (m) headers['content-range'] = `bytes ${from}-${all.length - 1}/${all.length}`
    return new Response(stream, { status: m ? 206 : 200, headers })
  }) as typeof fetch
  return { fetch: fn, calls }
}

/** Write streams whose writes fail a moment later, as a full disk does it; until `vi.restoreAllMocks()`. */
export function failingWrites(code: string): void {
  const real = fs.createWriteStream
  const write = (...a: unknown[]): void => void setTimeout(() => (a.at(-1) as (e: Error) => void)(Object.assign(new Error(`${code}: write`), { code })), 20)
  vi.spyOn(fs, 'createWriteStream').mockImplementation((path, o) => real(path, { ...(o as object), fs: { open: fs.open, close: fs.close, write } } as never))
}

export interface FakeSpawnCall {
  cmd: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd: string
  detached: boolean
}

/** A controllable child: `exit()` ends it, `stdout`/`stderr` are in-memory streams the test writes into. */
export interface FakeChild extends EventEmitter {
  pid: number
  stdout: PassThrough
  stderr: PassThrough
  call: FakeSpawnCall
  exited: boolean
  exit(code: number | null, signal?: NodeJS.Signals | null): void
}

/** A spawn that records its calls and returns FakeChilds (pids 1001, 1002, …). No real process. */
export function fakeSpawn(): { spawn: SpawnFn; children: FakeChild[]; calls: FakeSpawnCall[] } {
  const children: FakeChild[] = []
  const calls: FakeSpawnCall[] = []
  let pid = 1000
  const spawn: SpawnFn = (cmd, args, o) => {
    const call = { cmd, args: [...args], env: o.env, cwd: o.cwd, detached: o.detached }
    calls.push(call)
    const c = Object.assign(new EventEmitter(), {
      pid: ++pid,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      call,
      exited: false,
      exit(code: number | null, signal: NodeJS.Signals | null = null) {
        if (c.exited) return
        c.exited = true
        c.stdout.end()
        c.stderr.end()
        c.emit('exit', code, signal)
      }
    }) as FakeChild
    children.push(c)
    return c
  }
  return { spawn, children, calls }
}

/** A kill that records `(pid, sig)`; with `children`, a signal can end the matching fake child (`exitOn`). */
export function fakeKill(o: { children?: FakeChild[]; exitOn?: NodeJS.Signals[] } = {}): { kill: KillFn; calls: [number, NodeJS.Signals][] } {
  const calls: [number, NodeJS.Signals][] = []
  const kill: KillFn = (pid, sig) => {
    calls.push([pid, sig])
    if (o.exitOn?.includes(sig)) o.children?.find((c) => c.pid === pid)?.exit(null, sig)
  }
  return { kill, calls }
}
