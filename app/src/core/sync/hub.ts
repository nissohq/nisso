import type http from 'node:http'
import { readLiveAnswer, readLiveAsk, type LiveQueue, type LiveSource } from './live'
import { readRecord, type AppSide } from './apps-sync'
import { wireDoc, type DocStore, type PushFile, type PushOp } from './doc-store'
import { BOT_NAME, parseDocPath } from './docs'
import type { SyncVersion } from '../../shared/sync'
import type { HubStore } from './hub-store'
import type { SelectionHub } from './machine'
import { MEM_FILES } from './memory-items'
import type { MemStore } from './memory-store'
import { MEMORY_BACKENDS, type MemoryBackend } from '../../shared/engine'
import { hubCheckToken } from './pair'
import { isTreePath, MAX_FILE, type Tree } from './tree'
import { parseVersion, skewOf } from './version'

export interface SyncDevice {
  machineId: string | null
  gone?(): boolean
}

/**
 * The sync hub on the VPS (spec 2026-12-12 §4, §5): the one ordering point. It keeps when each machine was last seen
 * and the owner's selected machine, and serves the config and memory sync. Its HTTP routes sit on the brain's bridge
 * under `/api/sync/`: on the tailnet listener the bridge's gate 1 (the owner's Tailscale login) runs first, then the
 * sync token here; on the public listener a device session with the sync scope, then the sync token of that same Mac
 * (spec https pairing §6.7). The VPS's own machine uses the same operations in process (`forCaller(self)`).
 */
export interface Hub {
  forCaller(machine: string): SelectionHub
  /**
   * Handles `/api/sync/*`; false when the path is not a sync route. `device` is the public listener's principal
   * (spec https pairing §6.7): given, the sync token's Mac must be that device's machine id. The tailnet listener passes
   * nothing (its gate 1 and the sync token, as before). `gone` is asked when the body is there: true, and nothing is done.
   */
  handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, device?: SyncDevice | null): Promise<boolean>
}

export interface HubOptions {
  dataDir: string
  /** The VPS's own machine id. */
  self: string
  store: HubStore
  version: () => SyncVersion
  /** The paired Mac's id (the VPS's own screens may select it). */
  peer?: () => string | null
  now?: () => number
  /** Logged with key names only, never values. */
  log?: (msg: string) => void
  /** The VPS's open inbox items: every answer carries the count for the Mac's switcher row (§10). */
  waiting?: () => number
  /** The config documents (§5.1); without it the config routes answer 404. */
  docs?: DocStore
  /** The shared memory (§7); without it the memory routes answer 404. */
  mem?: MemStore
  /** The folders that both machines have (spec 2026-12-23): this machine's side; without it these routes answer 404. */
  trees?: Partial<Record<TreeName, Tree>>
  /** The published apps here; without it their route answers 404. */
  apps?: AppSide
  /** Live data of the published apps: what this machine's pages ask the Mac, and this machine's own services. */
  live?: { queue: LiveQueue; serve: LiveSource }
}

export const TREES = ['docs', 'apps'] as const
export type TreeName = (typeof TREES)[number]

/** What a file route is asked: in a header (base64url JSON), so that no file name is in an address, nor in a log of them. */
export const FILE_HEADER = 'x-nisso-file'
export interface FileAsk {
  path: string
  sha: string
  expect?: string | null
  at?: number
}
export const encodeAsk = (a: FileAsk): string => Buffer.from(JSON.stringify(a)).toString('base64url')

function fileAsk(req: http.IncomingMessage): FileAsk {
  const h = req.headers[FILE_HEADER]
  let a: Partial<FileAsk> | null = null
  try {
    a = JSON.parse(Buffer.from(typeof h === 'string' ? h : '', 'base64url').toString('utf8')) as Partial<FileAsk>
  } catch {
    /* refused below */
  }
  const isSha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  if (!a || !isTreePath(a.path) || !isSha(a.sha) || (a.expect != null && !isSha(a.expect))) throw new BadRequest('bad file')
  return { path: a.path, sha: a.sha, expect: a.expect ?? null, at: typeof a.at === 'number' && Number.isFinite(a.at) ? a.at : Date.now() }
}

const MAX_BODY = 2 * 1024 * 1024
/** A config push carries a change set (§12: at most 100 MB of files per bot, base64 on the wire). */
const MAX_PUSH_BODY = 160 * 1024 * 1024

class BadRequest extends Error {}
class Gone extends Error {}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(data)
}

function bytes(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > max) {
        reject(new BadRequest('too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function body(req: http.IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  const raw = await bytes(req, max)
  try {
    const v = raw.length ? JSON.parse(raw.toString('utf8')) : {}
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    throw new BadRequest('bad json')
  }
}

export function createHub(o: HubOptions): Hub {
  const now = o.now ?? Date.now
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))

  function forCaller(caller: string): SelectionHub {
    return {
      active: async () => o.store.active(),
      async setActive(machine) {
        if (machine !== o.self && machine !== caller && !(o.peer && machine === o.peer())) throw new BadRequest('bad machine')
        log(`selected machine -> ${machine === o.self ? 'hub' : 'peer'}`)
        return o.store.setActive(machine)
      }
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, device?: SyncDevice | null): Promise<boolean> {
    if (pathname !== '/api/sync' && !pathname.startsWith('/api/sync/')) return false
    const token = req.headers['x-nisso-sync']
    const caller = typeof token === 'string' ? hubCheckToken(o.dataDir, token) : null
    // D28: on the public path two independent secrets: the device session and the sync token of the same Mac.
    const deviceOk = device === undefined || (!!device && !!device.machineId && device.machineId === caller)
    if (!caller || req.headers['x-nisso-machine'] !== caller || !deviceOk) {
      send(res, 401, { error: 'unauthorized' })
      return true
    }
    const read = async (max?: number): Promise<Record<string, unknown>> => {
      const b = await body(req, max)
      if (device?.gone?.()) throw new Gone()
      return b
    }
    const time = now()
    o.store.seen(caller, 'mac', time)
    const waiting = o.waiting?.()
    if (typeof waiting === 'number') res.setHeader('x-nisso-waiting', String(waiting))
    const theirs = parseVersion(req.headers['x-nisso-version'])
    const mine = o.version()
    const skew = theirs ? skewOf(theirs, mine) : 'protocol'
    // The VPS's own cron gate reads it: while the Mac is on another version, the selection decides nothing for it.
    o.store.noteSkew(caller, skew, time)
    try {
      if (pathname === '/api/sync/hello') {
        send(res, 200, { time, version: mine, skew, hub: o.self })
        return true
      }
      // Every other route pauses on a version skew (§12): each machine keeps working on its own copy.
      if (skew) {
        send(res, 409, { error: 'skew', skew, version: mine, time })
        return true
      }
      // The messaging platforms' owner routes (`/api/sync/gateway/*`) are gone with the channels (spec 2026-12-18): only
      // a Mac on sync protocol 2 asked them, and it is paused above.
      const hub = forCaller(caller)
      const docs = o.docs
      const q = new URL(req.url ?? '/', 'http://x').searchParams
      if (docs && req.method === 'GET' && pathname === '/api/sync/changes') {
        const since = Number(q.get('since') ?? 0)
        send(res, 200, { time, ...docs.changes(Number.isFinite(since) && since >= 0 ? since : 0) })
        return true
      }
      const file = /^\/api\/sync\/files\/(docs|apps)\/(list|read|write|trash)$/.exec(pathname)
      const tree = file && o.trees?.[file[1] as TreeName]
      if (file && tree && req.method === (file[2] === 'list' ? 'GET' : 'POST')) {
        if (file[2] === 'list') {
          send(res, 200, { time, list: await tree.list() })
          return true
        }
        const a = fileAsk(req)
        const data = await bytes(req, file[2] === 'write' ? MAX_FILE : MAX_BODY)
        if (device?.gone?.()) throw new Gone()
        if (file[2] === 'write') send(res, 200, { time, answer: await tree.write(a.path, data, a.sha, a.expect ?? null, a.at as number) })
        else if (file[2] === 'trash') send(res, 200, { time, ok: await tree.trash(a.path, a.sha) })
        else {
          const found = await tree.read(a.path, a.sha)
          if (!found) send(res, 200, { time, gone: true })
          else {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': found.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
            res.end(found)
          }
        }
        return true
      }
      if (o.apps && req.method === 'POST' && pathname === '/api/sync/apps') {
        const b = await read()
        const slug = String(b.slug ?? '')
        const expect = typeof b.expect === 'string' ? b.expect : null
        const isSlug = (v: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/.test(v)
        const isN = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 999_999
        if (b.op === 'list') send(res, 200, { time, ...(await o.apps.records()) })
        else if (b.op === 'put') {
          const rec = readRecord(b.record)
          if (!rec) throw new BadRequest('bad app')
          send(res, 200, { time, ok: await o.apps.put(rec, expect) })
        } else if (b.op === 'clear' && isSlug(slug) && isN(b.n)) send(res, 200, { time, ok: await o.apps.clear(slug, b.n) })
        else if (!isSlug(slug) || expect === null) throw new BadRequest('bad app')
        else if (b.op === 'renumber' && isN(b.from) && isN(b.to)) send(res, 200, { time, ok: await o.apps.renumber(slug, b.from, b.to, expect) })
        else if (b.op === 'rename' && isSlug(String(b.to))) send(res, 200, { time, ok: await o.apps.rename(slug, String(b.to), expect) })
        else if (b.op === 'remove') send(res, 200, { time, ok: await o.apps.remove(slug, expect) })
        else throw new BadRequest('bad app')
        return true
      }
      if (o.live && req.method === 'POST' && pathname.startsWith('/api/sync/live/')) {
        if (pathname === '/api/sync/live/ask') {
          const ask = readLiveAsk((await read()).ask)
          if (!ask) throw new BadRequest('bad ask')
          send(res, 200, { time, answer: await o.live.serve(ask) })
          return true
        }
        if (pathname === '/api/sync/live/next') {
          await read()
          const gone = new AbortController()
          res.on('close', () => gone.abort())
          const work = await o.live.queue.next(undefined, gone.signal)
          // The device may have been removed while it waited.
          if (device?.gone?.()) throw new Gone()
          send(res, 200, { time: now(), work })
          return true
        }
        if (pathname === '/api/sync/live/answer') {
          const b = await read(MAX_PUSH_BODY)
          o.live.queue.answer(String(b.id ?? ''), readLiveAnswer(b.answer))
          send(res, 200, { time, ok: true })
          return true
        }
      }
      const mem = o.mem
      const backendOf = (v: unknown): MemoryBackend | null => (MEMORY_BACKENDS.includes(v as MemoryBackend) ? (v as MemoryBackend) : null)
      if (mem && req.method === 'GET' && pathname === '/api/sync/mem/changes') {
        const since = Number(q.get('since') ?? 0)
        const backend = backendOf(q.get('backend'))
        if (backend) mem.setBackend(caller, backend)
        send(res, 200, { time, ...mem.changes(Number.isFinite(since) && since >= 0 ? since : 0) })
        return true
      }
      if (mem && req.method === 'POST' && pathname === '/api/sync/mem/push') {
        const b = await read(MAX_PUSH_BODY)
        const bot = String(b.bot ?? '')
        if (!BOT_NAME.test(bot) || !Array.isArray(b.items)) throw new BadRequest('bad memory push')
        const backend = backendOf(b.backend)
        if (backend) mem.setBackend(caller, backend)
        send(res, 200, { time, ...mem.push(caller, bot, b.items) })
        return true
      }
      if (mem && req.method === 'POST' && pathname === '/api/sync/mem/file') {
        const b = await read()
        const bot = String(b.bot ?? '')
        const name = String(b.name ?? '')
        if (!BOT_NAME.test(bot) || !(MEM_FILES as readonly string[]).includes(name) || typeof b.text !== 'string' || typeof b.baseRev !== 'number') throw new BadRequest('bad memory file')
        send(res, 200, { time, result: mem.pushFile(caller, bot, name, b.text, b.baseRev) })
        return true
      }
      if (docs && req.method === 'GET' && pathname === '/api/sync/mcp') {
        send(res, 200, { time, places: docs.mcpPlaces() })
        return true
      }
      if (docs && req.method === 'GET' && pathname === '/api/sync/doc') {
        send(res, 200, { time, doc: wireDoc(docs.doc(q.get('path') ?? '')) })
        return true
      }
      if (docs && req.method === 'GET' && pathname === '/api/sync/history') {
        send(res, 200, { time, history: docs.history(q.get('path') ?? '') })
        return true
      }
      if (docs && req.method === 'GET' && pathname === '/api/sync/conflicts') {
        const since = Number(q.get('since') ?? 0)
        send(res, 200, { time, conflicts: docs.conflictsSince(Number.isFinite(since) ? since : 0) })
        return true
      }
      if (docs && req.method === 'POST' && pathname === '/api/sync/push') {
        const b = await read(MAX_PUSH_BODY)
        if (!Array.isArray(b.files) || !Array.isArray(b.ops ?? []) || typeof b.at !== 'number') throw new BadRequest('bad push')
        const files = (b.files as PushFile[]).filter((f) => f && typeof f.path === 'string' && parseDocPath(f.path) && typeof f.baseRev === 'number')
        const ops = ((b.ops ?? []) as PushOp[]).filter((x) => x && (x.kind === 'rename' || x.kind === 'delbot') && BOT_NAME.test(String(x.profile)) && (x.kind !== 'rename' || BOT_NAME.test(String(x.to))))
        // A save time later than the hub's own clock is clamped (a Mac clock ahead must not win every conflict).
        send(res, 200, { time, result: docs.push(caller, Math.min(b.at, time), files, ops) })
        return true
      }
      if (pathname === '/api/sync/active' && req.method === 'GET') {
        send(res, 200, { time, active: await hub.active() })
        return true
      }
      if (req.method !== 'POST') {
        send(res, 405, { error: 'method' })
        return true
      }
      const b = await read()
      switch (pathname) {
        case '/api/sync/mcp': {
          if (!docs) break
          const profile = String(b.profile ?? '')
          const server = String(b.server ?? '')
          const place = b.place === null ? null : String(b.place ?? '')
          if (!BOT_NAME.test(profile) || !server || server.length > 100 || (place !== null && place !== 'everywhere' && place !== caller && place !== o.self)) throw new BadRequest('bad place')
          docs.setMcpPlace(profile, server, place)
          send(res, 200, { time, ok: true })
          return true
        }
        case '/api/sync/restore': {
          if (!docs) break
          const path = String(b.path ?? '')
          if (!parseDocPath(path) || typeof b.rev !== 'number') throw new BadRequest('bad restore')
          send(res, 200, { time, rev: docs.restore(path, b.rev, caller, time) })
          return true
        }
        case '/api/sync/active': {
          const to = b.to === 'hub' ? o.self : b.to === 'caller' ? caller : null
          if (!to) throw new BadRequest('bad to')
          send(res, 200, { time, epoch: await hub.setActive(to) })
          return true
        }
      }
      send(res, 404, { error: 'not found' })
    } catch (e) {
      if (e instanceof BadRequest) send(res, 400, { error: 'bad request' })
      else if (e instanceof Gone) send(res, 401, { error: 'unauthorized' })
      else {
        log(`route ${pathname} failed: ${e instanceof Error ? e.message : String(e)}`)
        send(res, 500, { error: 'failed' })
      }
    }
    return true
  }

  return { forCaller, handle }
}
