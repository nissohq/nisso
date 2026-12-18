// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempUserData } from '../engine/fixtures'
import { ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError } from '../engine-api/http'
import { WriterStopped } from './stage'
import { writeConversations, type ConversationDeps } from './write-conversations'

type Json = Record<string, unknown>
interface Session extends Json {
  id: string
  title: string | null
  messages: Json[]
}
interface Request {
  sessions: Session[]
  profile: string
  request_id: string
  expected_revision: number
}

const MB = 1024 * 1024
const BOT = 'dev-nisso'
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
const refuse = (status: number, detail: unknown): never => {
  throw new EngineHttpError(status, JSON.stringify({ detail }))
}

/** The engine's import endpoint with its rules (`_mutate_session_request`, `_validate_import_payload` and `_import`). */
class Engine {
  sessions = new Map<string, Session>()
  /** Ids that the list leaves out, as it does with children and hidden conversations. */
  unlisted = new Set<string>()
  created = false
  requests: Request[] = []
  timeouts: (number | undefined)[] = []
  revisions = new Map<string, number>()
  /** Runs before each request; may throw. */
  beforeSend: (r: Request, n: number) => void = () => {}
  /** Runs after a request was carried out; when it throws, the answer is lost. */
  afterSend: (r: Request, n: number) => void = () => {}
  beforeGet: (path: string) => void = () => {}

  seed(...sessions: Partial<Session>[]) {
    this.created = true
    for (const s of sessions) this.sessions.set(String(s.id), { title: null, messages: [], ...s } as Session)
  }

  http = {
    get: async (path: string, query?: Json) => {
      this.beforeGet(path)
      expect(query?.profile).toBe(BOT)
      if (!this.created) return refuse(503, "Session store is not initialized. Start this profile's gateway to initialize it.")
      if (path === '/api/sessions') {
        const limit = Number(query!.limit)
        expect(limit).toBeLessThanOrEqual(100)
        expect(query!.archived).toBe('include')
        const listed = [...this.sessions.values()].filter((s) => !this.unlisted.has(s.id))
        const offset = Number(query!.offset ?? 0)
        return { sessions: listed.slice(offset, offset + limit).map(({ id, title }) => ({ id, title })), total: listed.length }
      }
      const [, part, snapshot] = /^\/api\/sessions\/([^/]+)(\/mutation-snapshot)?$/.exec(path)!
      const id = decodeURIComponent(part)
      if (!snapshot) return this.sessions.get(id) ?? refuse(404, 'Session not found')
      return { session_id: id, exists: this.sessions.has(id), runtime_revision: this.revision(id) }
    },
    send: async (method: string, path: string, body: unknown, _query?: unknown, timeoutMs?: number) => {
      expect([method, path]).toEqual(['POST', '/api/sessions/import'])
      // As it goes over the wire.
      const r = JSON.parse(JSON.stringify(body)) as Request
      const n = this.requests.push(r)
      this.timeouts.push(timeoutMs)
      this.beforeSend(r, n)
      const answer = this.import(r)
      this.afterSend(r, n)
      return answer
    }
  } as unknown as ConversationDeps['http']

  private revision = (id: string) => this.revisions.get(id) ?? (this.sessions.has(id) ? 1 : 0)

  private import(r: Request) {
    const errors: Json[] = []
    r.sessions.forEach((s, index) => {
      const bad = (error: string) => errors.push({ index, error, session_id: s.id })
      if (bytes(s) > 5 * MB) bad('session exceeds the import size limit')
      else if (s.messages.length > 10_000) bad('messages exceeds the per-session import limit')
      else if (s.messages.some((m) => !m.role)) bad('messages[0].role must be a non-empty string')
    })
    if (errors.length) refuse(400, { errors })
    expect(r.sessions.length).toBeLessThanOrEqual(500)
    expect(bytes(r)).toBeLessThanOrEqual(25 * MB)
    if (r.expected_revision !== this.revision(r.sessions[0].id)) refuse(409, 'revision_conflict')
    const next = new Map(this.sessions)
    const titles = new Set([...next.values()].map((s) => s.title))
    const imported: string[] = []
    const skipped: string[] = []
    for (const s of r.sessions) {
      if (next.has(s.id)) {
        skipped.push(s.id)
        continue
      }
      if (s.title !== null && titles.has(s.title)) refuse(503, 'storage_unavailable')
      titles.add(s.title)
      next.set(s.id, s)
      imported.push(s.id)
    }
    this.sessions = next
    this.created = true
    const detached = r.sessions.filter((s) => imported.includes(s.id) && s.parent_session_id && !next.has(String(s.parent_session_id))).length
    return { ok: true, imported: imported.length, skipped: skipped.length, detached, imported_ids: imported, skipped_ids: skipped, errors: [] }
  }

  titles = () => Object.fromEntries([...this.sessions.values()].map((s) => [s.id, s.title]))
  sent = () => this.requests.map((r) => r.sessions.map((s) => s.id))
}

let engine: Engine
let file: string
let log: ReturnType<typeof vi.spyOn>

const says = (role: string, content: string, timestamp = 1_700_000_000): Json => ({ role, content, timestamp, active: 1 })
const talk = (id: string, o: Json = {}) =>
  ({ id, source: 'cli', title: null, parent_session_id: null, started_at: 1_700_000_000, ended_at: null, messages: [says('user', `Question ${id}`)], ...o }) as Session
const many = (n: number, o: (i: number) => Json = () => ({})) => Array.from({ length: n }, (_, i) => talk(`s${i}`, o(i)))
/** What a new export of the source writes. */
const stage = (sessions: (Session | string)[]) => {
  file = join(tempUserData(), 'sessions.jsonl')
  fs.writeFileSync(file, sessions.map((s) => `${typeof s === 'string' ? s : JSON.stringify(s)}\n`).join(''))
}
const write = (o: Partial<ConversationDeps> = {}) =>
  writeConversations({ http: engine.http, retired: new Set(), onProgress: () => {}, cancelled: () => false, wait: async () => {}, ...o }, file, BOT)
const stopped = async (p: Promise<unknown>): Promise<WriterStopped> => {
  const e = await p.then(
    () => null,
    (x: unknown) => x
  )
  expect(e).toBeInstanceOf(WriterStopped)
  return e as WriterStopped
}

beforeEach(() => {
  engine = new Engine()
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

// Some write hundreds of conversations several times over, which on a busy Mac takes longer than the usual 5 s.
vi.setConfig({ testTimeout: 60_000 })

describe('batches', () => {
  it('a conversation arrives unchanged, without what is only for the report', async () => {
    const messages = [says('user', 'ž   🍞\r\n'), { role: 'assistant', content: null, tool_calls: [{ id: 't', arguments: '{"a": 1.50}' }] }]
    const s = talk('a:b.c-1', { title: '  Hermes Agent and "OpenClaw" ', cwd: '/x', messages })
    stage([{ ...s, _unmapped: 2 }, talk('b', { _unmapped: 0 }), talk('c', { _unmapped: 3 })])
    expect(await write()).toEqual({ done: 3, skipped: [], warnings: [{ name: 'conversations', code: 'noCounterpart', count: 5 }] })
    expect(engine.sessions.get('a:b.c-1')).toEqual(s)
    expect(log).not.toHaveBeenCalled()
  })

  it('a batch never passes 500 conversations, 50,000 messages or 8 MB', async () => {
    stage(many(1201))
    await write()
    expect(engine.requests.map((r) => r.sessions.length)).toEqual([500, 500, 201])

    engine = new Engine()
    stage(many(6, () => ({ messages: Array.from({ length: 9_500 }, () => says('user', 'x')) })))
    await write()
    expect(engine.requests.map((r) => r.sessions.length)).toEqual([5, 1])

    engine = new Engine()
    stage(many(5, () => ({ messages: [says('user', 'ž'.repeat(1.5 * MB))] })))
    await write()
    expect(engine.requests.map((r) => r.sessions.length)).toEqual([2, 2, 1])
    expect(engine.requests.every((r) => bytes(r.sessions) <= 8 * MB)).toBe(true)
  })

  it('every batch has a fresh request_id, the revision of its first conversation and 120 s', async () => {
    stage(many(501))
    await write()
    expect(new Set(engine.requests.map((r) => r.request_id)).size).toBe(2)
    expect(engine.requests[0].request_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(engine.requests.map((r) => [r.profile, r.expected_revision])).toEqual([
      [BOT, 0],
      [BOT, 0]
    ])
    expect(engine.timeouts).toEqual([120_000, 120_000])
  })

  it('a 409 reads the revision again and repeats', async () => {
    stage([talk('a')])
    engine.seed({ id: 'other' })
    engine.beforeSend = (_, n) => void (n === 1 && engine.revisions.set('a', 7))
    expect(await write()).toEqual({ done: 1, skipped: [] })
    expect(engine.requests.map((r) => r.expected_revision)).toEqual([0, 7])
    expect(engine.requests[0].request_id).not.toBe(engine.requests[1].request_id)
  })

  it('a 409 without end stops it', async () => {
    stage([talk('a')])
    engine.beforeSend = () => refuse(409, 'revision_conflict')
    expect(await stopped(write())).toMatchObject({ errorCode: 'importer.conversationsFailed', report: { done: 0, skipped: [] } })
    expect(engine.requests.length).toBeLessThan(10)
  })

  it('tells how many are through', async () => {
    const seen: number[] = []
    stage([...many(501), talk('gone')])
    await write({ onProgress: (n) => seen.push(n), retired: new Set(['gone']) })
    expect(seen[0]).toBe(0)
    expect(seen).toContain(500)
    expect(seen.at(-1)).toBe(502)
  })
})

describe('what does not come', () => {
  it('a 400 names the bad entries: they are listed, the rest is sent again without them', async () => {
    stage([talk('a'), talk('b', { title: 'Bad one', messages: [{ content: 'secret words' }] }), talk('c'), talk('d', { messages: [{ content: 'x' }] })])
    expect(await write()).toEqual({
      done: 2,
      skipped: [
        { name: 'Bad one', reason: 'failed' },
        { name: 'd', reason: 'failed' }
      ]
    })
    expect(engine.sent()).toEqual([
      ['a', 'b', 'c', 'd'],
      ['a', 'c']
    ])
  })

  it('a 503 halves the batch until the bad one is alone; the others arrive', async () => {
    stage(many(40))
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id === 's17') && refuse(503, 'storage_unavailable'))
    expect(await write()).toEqual({ done: 39, skipped: [{ name: 's17', reason: 'failed' }] })
    expect(engine.sessions.size).toBe(39)
  })

  it.each([
    [400, 'Invalid session import payload'],
    [413, 'Session import payload is too large'],
    [500, 'Internal server error']
  ])('so does a %i that names none', async (status, detail) => {
    stage(many(9))
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id === 's8') && refuse(status, detail))
    expect(await write()).toEqual({ done: 8, skipped: [{ name: 's8', reason: 'failed' }] })
  })

  it('an engine that goes away does not make the rest failed', async () => {
    stage(many(600))
    engine.beforeSend = (_, n) => {
      if (n < 2) return
      engine.beforeGet = () => {
        throw new ServerUnreachableError()
      }
      refuse(503, 'storage_unavailable')
    }
    expect(await stopped(write())).toMatchObject({ errorCode: 'importer.conversationsFailed', report: { done: 500, skipped: [] } })
    engine.beforeSend = engine.beforeGet = () => {}
    expect(await write()).toEqual({ done: 600, skipped: [] })
    expect(engine.sessions.size).toBe(600)
  })

  it('nor does a storage that takes nothing more while the engine still answers', async () => {
    stage(many(600))
    engine.beforeSend = (_, n) => void (n > 1 && refuse(503, 'storage_unavailable'))
    expect(await stopped(write())).toMatchObject({ report: { done: 500, skipped: [] } })
    expect(engine.requests.length).toBeLessThan(60)
    engine.beforeSend = () => {}
    expect(await write()).toEqual({ done: 600, skipped: [] })
  })

  it.each([
    [503, 'owner_unreachable'],
    [503, 'runtime_draining'],
    [409, 'the storage belongs to another process'],
    [404, 'Unknown profile'],
    [403, 'profile_mismatch']
  ])('a %i %s stops it at once', async (status, detail) => {
    stage(many(9))
    engine.beforeSend = () => refuse(status, detail)
    await stopped(write())
    expect(engine.requests).toHaveLength(1)
  })

  it('a passing fault lists nothing and numbers nothing', async () => {
    stage([talk('a', { title: 'Plan' })])
    engine.beforeSend = (_, n) => void (n === 1 && refuse(503, 'storage_unavailable'))
    expect(await write()).toEqual({ done: 1, skipped: [] })
    expect(engine.titles()).toEqual({ a: 'Plan' })
  })

  it.each([0, 1])('refusals of everything, for fewer than ten conversations, leave them open (%i in the bot)', async (own) => {
    if (own) engine.seed({ id: 'own' })
    stage(many(5, (i) => ({ title: `T${i}` })))
    engine.beforeSend = () => refuse(503, 'storage_unavailable')
    for (let call = 0; call < 2; call++) {
      expect(await stopped(write())).toMatchObject({ errorCode: 'importer.conversationsFailed', report: { done: 0, skipped: [] } })
    }
    engine.beforeSend = () => {}
    expect(await write()).toEqual({ done: 5, skipped: [] })
    expect(engine.titles()).toMatchObject({ s0: 'T0', s4: 'T4' })
  })

  it.each([3, 8, 12, 20])('a fault of %i requests that then ends costs nothing', async (bad) => {
    stage(many(40, (i) => ({ title: `T${i}` })))
    const waits: number[] = []
    engine.beforeSend = (_, n) => void (n <= bad && refuse(503, 'storage_unavailable'))
    const first = await write({ wait: async (ms) => waits.push(ms) }).catch((e: WriterStopped) => e.report)
    expect(first.skipped).toEqual([])
    expect(await write()).toEqual({ done: 40, skipped: [] })
    expect(engine.titles()).toEqual(Object.fromEntries(many(40).map(({ id }, i) => [id, `T${i}`])))
    if (bad > 6) expect(waits.length).toBeGreaterThan(0)
  })

  it('a fault in the middle of a long conversation costs none of its parts', async () => {
    const messages = [1, 2, 3].map((n) => says('user', String(n).repeat(3 * MB)))
    stage([talk('big', { title: 'Long', messages }), talk('z')])
    engine.beforeSend = (_, n) => void (n <= 4 && refuse(503, 'storage_unavailable'))
    expect(await write()).toEqual({ done: 2, skipped: [] })
    expect(['big-p1', 'big-p2', 'big'].flatMap((id) => engine.sessions.get(id)!.messages)).toEqual(messages)
    expect(engine.sessions.get('big')!.parent_session_id).toBe('big-p2')
  })

  it.each([0, 1])('a bad one that is all there is to bring is failed in the third call (%i in the bot)', async (own) => {
    if (own) engine.seed({ id: 'own' })
    stage([talk('bad', { title: 'Bad' })])
    engine.beforeSend = () => refuse(503, 'storage_unavailable')
    await stopped(write())
    await stopped(write())
    expect(await write()).toEqual({ done: 0, skipped: [{ name: 'Bad', reason: 'failed' }] })
    // A new export tries it again.
    engine.beforeSend = () => {}
    stage([talk('bad', { title: 'Bad' })])
    expect((await write()).done).toBe(1)
  })

  it.each(['first', 'last'])('a block of bad ones that comes %s does not hold back the good ones', async (place) => {
    const bad = Array.from({ length: 10 }, (_, i) => talk(`bad${i}`))
    const good = many(50, (i) => ({ title: i % 2 ? 'Same' : null }))
    stage(place === 'first' ? [...bad, ...good] : [...good, ...bad])
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id.startsWith('bad')) && refuse(503, 'storage_unavailable'))
    let calls = 1
    let report = null
    while (!report && calls < 6) report = await write().catch((e) => void (e instanceof WriterStopped && calls++))
    expect(calls).toBeLessThan(6)
    expect(report).toEqual({ done: 50, skipped: bad.map(({ id }) => ({ name: id, reason: 'failed' })) })
    expect(engine.sessions.size).toBe(50)
  })

  it.each([2, 3, 4, 5, 6, 7, 8, 9])('a fault of any length costs none of %i good ones', async (n) => {
    const lost: string[] = []
    for (let fault = 1; fault <= 60; fault++) {
      engine = new Engine()
      stage(many(n, (i) => ({ title: `T${i}` })))
      let sent = 0
      engine.beforeSend = () => void (++sent <= fault && refuse(503, 'storage_unavailable'))
      let report = null
      let calls = 0
      while (!report && ++calls < 6) report = await write().catch((e) => void expect(e).toBeInstanceOf(WriterStopped))
      // One that lasts for three whole calls cannot be told from bad conversations.
      if (sent <= fault) expect({ calls, done: report?.done }).toEqual({ calls: 3, done: 0 })
      else if (report?.done !== n || report.skipped.length) lost.push(`${fault}: ${report?.done}`)
    }
    expect(lost).toEqual([])
  })

  describe('a disk with room for short ones only', () => {
    const long = (n: number) => Array.from({ length: n }, (_, i) => talk(`long${i}`, { title: `Long ${i}`, messages: [says('user', 'x'.repeat(0.1 * MB))] }))
    const full = (r: Request) => void (bytes(r) > 0.05 * MB && refuse(503, 'storage_unavailable'))

    it.each([5, 30])('%i long ones stay open, also where the free space is not known', async (n) => {
      engine.seed({ id: 'own' })
      stage(long(n))
      engine.beforeSend = full
      expect((await stopped(write())).report).toEqual({ done: 0, skipped: [] })
      expect((await stopped(write())).report).toEqual({ done: 0, skipped: [] })
      engine.beforeSend = () => {}
      expect(await write()).toEqual({ done: n, skipped: [] })
      expect(engine.titles()).toMatchObject({ long0: 'Long 0' })
    })

    it('stops at the first refusal when little space is known to be left, however often', async () => {
      stage([...many(20), ...long(5)])
      engine.beforeSend = full
      for (let call = 0; call < 5; call++) {
        engine.requests = []
        expect(await stopped(write({ freeSpace: async () => 199 * MB }))).toMatchObject({ errorCode: 'importer.diskFull', report: { done: 0, skipped: [] } })
        expect(engine.requests).toHaveLength(1)
      }
      engine.beforeSend = () => {}
      expect(await write({ freeSpace: async () => 199 * MB })).toEqual({ done: 25, skipped: [] })
    })

    it('enough space, or an answer that fails, changes nothing', async () => {
      for (const freeSpace of [async () => 200 * MB, async () => Promise.reject(new Error('x'))]) {
        engine = new Engine()
        stage(many(9))
        engine.beforeSend = (r) => void (r.sessions.some((s) => s.id === 's4') && refuse(503, 'storage_unavailable'))
        expect(await write({ freeSpace })).toEqual({ done: 8, skipped: [{ name: 's4', reason: 'failed' }] })
      }
    })
  })

  it('a refused one that was deleted meanwhile is deletedHere', async () => {
    stage([talk('a'), talk('b'), talk('c')])
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id !== 'c') && refuse(503, 'storage_unavailable'))
    expect(await write({ retiredNow: async () => new Set(['b']) })).toEqual({
      done: 1,
      skipped: [
        { name: 'a', reason: 'failed' },
        { name: 'b', reason: 'deletedHere' }
      ]
    })
  })

  it('a child whose parent is not there is counted', async () => {
    stage([talk('a', { parent_session_id: 'old' }), talk('b', { parent_session_id: 'a' })])
    expect(await write()).toEqual({ done: 2, skipped: [], warnings: [{ name: 'conversations', code: 'detached', count: 1 }] })
  })

  it('an id in retired is never sent and becomes deletedHere', async () => {
    stage([talk('a', { title: 'Gone' }), talk('b')])
    expect(await write({ retired: new Set(['a']) })).toEqual({ done: 1, skipped: [{ name: 'Gone', reason: 'deletedHere' }] })
    expect(engine.sent()).toEqual([['b']])
  })

  it('one deleted while it runs is deletedHere where the engine says so', async () => {
    stage([talk('a'), talk('b')])
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id === 'a') && refuse(409, 'admission_conflict'))
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'a', reason: 'deletedHere' }] })
  })

  it('damaged lines and a repeated id are counted, and the others arrive', async () => {
    stage(['{"id": "x", "mess', '[]', talk('a'), '', JSON.stringify({ id: '', messages: [] }), talk('a', { title: 'Again' })])
    expect(await write()).toEqual({
      done: 1,
      skipped: [
        { name: 'conversations', reason: 'unreadable', count: 3 },
        { name: 'conversations', reason: 'duplicate', count: 1 }
      ]
    })
  })

  it('a long title is cut in the report only', async () => {
    const title = '🍞'.repeat(300)
    stage([talk('a', { title, messages: [{}] }), talk('b', { title: `${title}.` })])
    const { skipped } = await write()
    expect([...skipped[0].name]).toHaveLength(81)
    expect(engine.titles().b).toBe(`${title}.`)
  })
})

describe('ids', () => {
  it('one that the app could not open gets a safe one, the same each time, and its child finds it', async () => {
    const sessions = [talk('old/ id ž'), talk('..'), talk('child', { parent_session_id: 'old/ id ž' })]
    stage(sessions)
    expect((await write()).done).toBe(3)
    const ids = [...engine.sessions.keys()]
    expect(ids[0]).toMatch(/^import-[0-9a-f]{32}$/)
    expect(ids[1]).toMatch(/^import-[0-9a-f]{32}$/)
    expect(engine.sessions.get('child')!.parent_session_id).toBe(ids[0])
    stage(sessions)
    expect((await write()).done).toBe(0)
    engine = new Engine()
    stage(sessions.slice(0, 1))
    expect((await write({ retired: new Set([ids[0]]) })).skipped).toEqual([{ name: 'old/ id ž', reason: 'deletedHere' }])
  })

  it('ids the engine skips count as exists', async () => {
    stage([talk('a'), talk('b')])
    // It comes to be between the look and the request.
    engine.beforeSend = () => engine.seed({ id: 'b' })
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'conversations', reason: 'exists', count: 1 }] })
  })

  it('a second run adds nothing', async () => {
    const big = talk('big', { title: 'Same', messages: [says('user', 'x'.repeat(3 * MB)), says('user', 'y'.repeat(3 * MB))] })
    const sessions = [...many(120, (i) => ({ title: i % 2 ? 'Same' : `T${i}` })), big]
    stage(sessions)
    expect((await write()).done).toBe(121)
    const before = engine.titles()
    engine.unlisted = new Set(['s1', 's3', 'big-p1'])
    engine.requests = []
    stage(sessions)
    expect(await write()).toEqual({ done: 0, skipped: [{ name: 'conversations', reason: 'exists', count: 121 }] })
    expect(engine.requests).toEqual([])
    expect(engine.titles()).toEqual(before)
  })
})

describe('titles', () => {
  it('a title the bot already has is numbered; so is one twice in the same batch', async () => {
    engine.seed(...Array.from({ length: 150 }, (_, i) => ({ id: `own${i}`, title: `Own ${i}` })), { id: 'x', title: 'Plan' }, { id: 'y', title: 'Plan (3)' })
    const titles = { a: 'Plan', b: 'New', c: 'New', d: 'Plan', e: 'Own 149', f: 'new' }
    stage(Object.entries(titles).map(([id, title]) => talk(id, { title })))
    expect(await write()).toEqual({ done: 6, skipped: [] })
    expect(engine.titles()).toMatchObject({ a: 'Plan (2)', b: 'New', c: 'New (2)', d: 'Plan (4)', e: 'Own 149 (2)', f: 'new' })
    expect(engine.requests).toHaveLength(1)
  })

  it('a conversation that is there already uses up no number', async () => {
    engine.seed({ id: 'a', title: 'Plan' }, { id: 'b', title: 'Renamed here' })
    stage([talk('a', { title: 'Plan' }), talk('b', { title: 'Plan' }), talk('c', { title: 'Plan' }), talk('d', { title: 'Other' })])
    await write()
    expect(engine.titles()).toEqual({ a: 'Plan', b: 'Renamed here', c: 'Plan (2)', d: 'Other' })
  })

  it('a numbered title stays within 100 characters', async () => {
    const title = '🍞'.repeat(100)
    stage([talk('a', { title }), talk('b', { title })])
    await write()
    expect(engine.titles().a).toBe(title)
    expect(engine.titles().b).toBe(`${'🍞'.repeat(96)} (2)`)
  })

  it('no title and an empty one are the same, and clash with none', async () => {
    stage([talk('a', { title: '' }), talk('b', { title: '' }), talk('c', { title: ' ' })])
    expect((await write()).done).toBe(3)
    expect(engine.titles()).toEqual({ a: null, b: null, c: null })
  })

  it('a title held only by conversations that the list leaves out gives way too', async () => {
    engine.seed({ id: 'child', title: 'Plan' }, { id: 'child2', title: 'Plan (2)' })
    engine.unlisted = new Set(['child', 'child2'])
    stage([...many(20), talk('abcdefghijklmnop', { title: 'Plan' })])
    expect(await write()).toEqual({ done: 21, skipped: [] })
    expect(engine.titles().abcdefghijklmnop).toBe('Plan (efghijklmnop)')
  })
})

describe('conversations over the limits', () => {
  const parts = () => [...engine.sessions.values()]

  it('over 10,000 messages: linked parts, every message unchanged and in order', async () => {
    const messages = Array.from({ length: 20_000 }, (_, i) => says(i % 100 ? 'assistant' : 'user', `m${i}`, 1_700_000_000 + i))
    const long = { title: 'Long', parent_session_id: 'parent', messages, ended_at: 1_800_000_000, input_tokens: 5, end_reason: 'user_exit' }
    stage([talk('parent'), talk('big', long)])
    expect(await write()).toEqual({ done: 2, skipped: [] })
    const [, p1, p2, last] = parts()
    expect([p1.id, p2.id, last.id]).toEqual(['big-p1', 'big-p2', 'big'])
    expect([p1, p2, last].flatMap((p) => p.messages)).toEqual(messages)
    for (const p of [p1, p2]) {
      expect(p).toMatchObject({ title: null, end_reason: 'compression', input_tokens: 0, ended_at: p.messages.at(-1)!.timestamp })
      expect(p.messages.length).toBeLessThanOrEqual(9_000)
    }
    expect([p1, p2, last].map((p) => p.parent_session_id)).toEqual(['parent', 'big-p1', 'big-p2'])
    expect(last).toMatchObject({ title: 'Long', end_reason: 'user_exit', ended_at: 1_800_000_000, input_tokens: 5 })
    // Not before the end of the part before it, or it would not count as its continuation.
    expect(Number(p2.started_at)).toBeGreaterThanOrEqual(Number(p1.ended_at))
    expect([p2, last].every((p) => p.messages[0].role === 'user')).toBe(true)
  })

  it('over 5 MB, counted in bytes: parts of at most 4.5 MB, cut before a user message when there is one', async () => {
    const big = 'ž'.repeat(0.7 * MB)
    const roles = ['user', 'assistant', 'tool', 'user', 'assistant', 'assistant', 'tool', 'assistant']
    const messages = roles.map((role) => says(role, role === 'user' ? 'x' : big))
    stage([talk('big', { messages })])
    await write()
    expect(parts().flatMap((p) => p.messages)).toEqual(messages)
    expect(parts().map((p) => p.messages.length)).toEqual([3, 4, 1])
    expect(parts().every((p) => bytes(p) <= 4.5 * MB)).toBe(true)
  })

  it('the parts of one can go over several batches', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => says('user', String(i % 10).repeat(MB)))
    stage([talk('a'), talk('big', { messages }), talk('z')])
    expect(await write()).toEqual({ done: 3, skipped: [] })
    expect(engine.requests.length).toBeGreaterThan(1)
    expect(parts().flatMap((p) => (p.id.startsWith('big') ? p.messages : []))).toEqual(messages)
  })

  it('one whose first part is refused for a while comes whole and with its title', async () => {
    const messages = Array.from({ length: 20 }, (_, i) => says('user', String(i % 10).repeat(MB)))
    stage([talk('big', { title: 'Long', messages }), talk('z')])
    engine.beforeSend = (r) => void (!engine.sessions.has('z') && r.sessions.some((s) => s.id === 'big-p1') && refuse(503, 'storage_unavailable'))
    expect(await write()).toEqual({ done: 2, skipped: [] })
    expect(engine.titles()).toMatchObject({ big: 'Long' })
    expect(parts().flatMap((p) => (p.id.startsWith('big') ? p.messages : []))).toEqual(messages)
  })

  it('a part that came does not show that the engine takes conversations', async () => {
    const messages = [says('user', 'x'.repeat(3 * MB)), says('user', 'y'.repeat(3 * MB))]
    stage([talk('big', { messages }), talk('other')])
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id !== 'big-p1') && refuse(503, 'storage_unavailable'))
    expect((await stopped(write())).report).toEqual({ done: 0, skipped: [] })
    expect((await stopped(write())).report).toEqual({ done: 0, skipped: [] })
    engine.beforeSend = () => {}
    expect(await write()).toEqual({ done: 2, skipped: [] })
  })

  it('one message over 5 MB is listed as tooBig, and the others arrive', async () => {
    const messages = [says('user', 'a'), says('assistant', 'x'.repeat(5 * MB)), says('user', 'b')]
    stage([talk('a', { title: 'Picture', messages }), talk('b', { title: 'Only that', messages: [messages[1]] }), talk('c')])
    expect(await write()).toEqual({
      done: 2,
      skipped: [
        { name: 'Only that', reason: 'tooBig' },
        { name: 'Picture', reason: 'tooBig', count: 1 }
      ]
    })
    expect(engine.sessions.get('a')!.messages).toEqual([messages[0], messages[2]])
  })

  it('when a part is refused, the conversation is listed and nothing more of it is sent', async () => {
    const messages = [says('user', 'x'.repeat(3 * MB)), { content: 'y'.repeat(3 * MB) }, says('user', 'z'.repeat(3 * MB))]
    stage([talk('big', { title: 'Broken', messages }), talk('b')])
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'Broken', reason: 'failed' }] })
    expect([...engine.sessions.keys()]).toEqual(['b'])
  })
})

describe('parts', () => {
  const messages = [1, 2, 3].map((n) => says('user', String(n).repeat(3 * MB)))
  const big = () => talk('big', { title: 'Long', messages })
  /** Of the conversation and its parts, from the last one back. */
  const chain = () => {
    const found: Json[] = []
    for (let s = engine.sessions.get('big'); s; s = engine.sessions.get(String(s.parent_session_id))) found.unshift(...s.messages)
    return found
  }

  it('says when the first ones came and a later one was refused', async () => {
    stage([big(), talk('z')])
    engine.beforeSend = (r) => void (r.sessions.some((s) => s.id === 'big') && refuse(503, 'storage_unavailable'))
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'Long', reason: 'failed' }], warnings: [{ name: 'Long', code: 'partial', count: 2 }] })
  })

  it.each([
    ['before', () => [talk('big-p1'), big()]],
    ['after', () => [big(), talk('big-p1'), talk('child', { parent_session_id: 'big-p1' })]]
  ])('a conversation with the id of a part, %s it in the file, loses nothing', async (_, sessions) => {
    stage(sessions())
    const { done, skipped } = await write()
    expect({ done, skipped }).toEqual({ done: sessions().length, skipped: [] })
    expect(chain()).toEqual(messages)
    const other = [...engine.sessions.values()].find((s) => s.messages[0].content === 'Question big-p1')!
    const child = engine.sessions.get('child')
    if (child) expect(child.parent_session_id).toBe(other.id)
    stage(sessions())
    expect((await write()).done).toBe(0)
  })

  it('a conversation named like a part comes once, when the long one is there already', async () => {
    const short = { ...big(), messages: [says('user', 'short')] }
    stage([short, talk('big-p1')])
    await write()
    stage([big(), talk('big-p1')])
    expect(await write()).toEqual({ done: 0, skipped: [{ name: 'conversations', reason: 'exists', count: 2 }] })
    expect([...engine.sessions.keys()]).toEqual(['big', 'big-p1'])
  })

  it('one that is new since the parts came is not taken for a part', async () => {
    stage([big()])
    await write()
    stage([big(), talk('big-p1', { started_at: 5 })])
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'conversations', reason: 'exists', count: 1 }] })
    expect(chain()).toEqual(messages)
  })

  it('nor does one that the bot has, or had', async () => {
    engine.seed({ id: 'big-p1', title: 'Mine', messages: [says('user', 'mine')] })
    stage([big()])
    expect(await write()).toEqual({ done: 1, skipped: [] })
    expect(chain()).toEqual(messages)
    expect(engine.sessions.get('big-p1')!.messages).toEqual([says('user', 'mine')])

    engine = new Engine()
    stage([big()])
    expect((await write({ retired: new Set(['big-p2']) })).done).toBe(1)
    expect(chain()).toEqual(messages)
    expect(engine.sessions.has('big-p2')).toBe(false)
  })
})

describe('stopping and going on', () => {
  it('stops between batches when cancelled', async () => {
    stage(many(1200))
    let cancel = false
    engine.afterSend = () => void (cancel = true)
    const e = await stopped(write({ cancelled: () => cancel }))
    expect(e).toMatchObject({ errorCode: 'importer.cancelled', report: { done: 500, skipped: [] } })
    expect(engine.requests).toHaveLength(1)
    engine.afterSend = () => {}
    expect(await write()).toEqual({ done: 1200, skipped: [] })
    expect(engine.requests.map((r) => r.sessions.length)).toEqual([500, 500, 200])
  })

  it('what arrived although its answer was lost counts as brought', async () => {
    const big = talk('big', { messages: Array.from({ length: 5 }, () => says('user', 'x'.repeat(2 * MB))) })
    stage([big, ...many(300, (i) => ({ title: i % 2 ? 'Same' : null })), talk('bad', { title: 'Bad', messages: [{}] })])
    let known = 0
    engine.afterSend = () => {
      if (engine.sessions.size === known) return
      known = engine.sessions.size
      throw new ServerUnreachableError()
    }
    let cuts = 0
    let report = null
    while (!report && cuts < 10) report = await write().catch((e) => void (e instanceof WriterStopped && cuts++))
    expect(cuts).toBeGreaterThan(1)
    expect(report).toEqual({ done: 301, skipped: [{ name: 'Bad', reason: 'failed' }] })
    expect(engine.sessions.size).toBe(303)
    // None, "Same", and "Same (2)" to "Same (150)".
    expect(new Set(Object.values(engine.titles())).size).toBe(151)
    expect(Object.values(engine.titles())).toContain('Same (150)')
  })

  it('one that brings the engine down is sent alone the next time, and then no more', async () => {
    stage([...many(5), talk('bad', { title: 'Bad' }), ...many(5).map((s) => ({ ...s, id: `z${s.id}` }))])
    engine.beforeSend = (r) => {
      if (r.sessions.some((s) => s.id === 'bad')) throw new ServerUnreachableError()
    }
    expect((await stopped(write())).report.done).toBe(0)
    expect((await stopped(write())).report).toEqual({ done: 5, skipped: [] })
    expect(await write()).toEqual({ done: 10, skipped: [{ name: 'Bad', reason: 'failed' }] })
    expect(engine.sent().filter((ids) => ids.includes('bad')).map((ids) => ids.length)).toEqual([11, 1])
  })

  it('one whose answer was lost twice but that is there has come', async () => {
    stage([talk('a')])
    engine.beforeSend = () => {
      throw new ServerUnreachableError()
    }
    await stopped(write())
    engine.beforeSend = () => {}
    engine.afterSend = () => {
      throw new ServerUnreachableError()
    }
    await stopped(write())
    expect(await write()).toEqual({ done: 1, skipped: [] })
  })

  it('an engine that is away, or a cancel, says nothing about a conversation', async () => {
    stage(many(3))
    engine.beforeGet = () => {
      throw new ServerUnreachableError()
    }
    for (let i = 0; i < 4; i++) await stopped(write())
    engine.beforeGet = () => {}
    let cancelled = false
    engine.beforeSend = () => {
      cancelled = true
      throw new ServerUnreachableError()
    }
    for (let i = 0; i < 4; i++) await stopped(write({ cancelled: () => cancelled })).then(() => (cancelled = false))
    engine.beforeSend = () => {}
    engine.requests = []
    expect(await write()).toEqual({ done: 3, skipped: [] })
    expect(engine.sent()).toEqual([['s0', 's1', 's2']])
  })

  it('a stop within a halved batch counts nothing twice', async () => {
    stage([...many(64, (i) => ({ _unmapped: i ? 0 : 1 })), talk('gone')])
    const retired = new Set(['gone'])
    engine.beforeSend = (r, n) => {
      if (n === 5) throw new ServerUnreachableError()
      if (r.sessions.some((s) => s.id === 's40')) refuse(503, 'storage_unavailable')
    }
    const e = await stopped(write({ retired }))
    expect(e.report.done).toBe(32)
    expect(engine.sessions.size).toBe(32)
    engine.beforeSend = () => {}
    // Nor does one that ends before it has read that far.
    engine.beforeGet = () => refuse(500, 'down')
    expect((await stopped(write({ retired }))).report).toEqual(e.report)
    engine.beforeGet = () => {}
    expect(await write({ retired })).toEqual({
      done: 64,
      skipped: [{ name: 'gone', reason: 'deletedHere' }],
      warnings: [{ name: 'conversations', code: 'noCounterpart', count: 1 }]
    })
  })

  it('a new export in the same place is read from its start', async () => {
    stage(many(3))
    await write()
    fs.writeFileSync(file, `${JSON.stringify(talk('n1'))}\n${JSON.stringify(talk('s1'))}\n`)
    expect(await write()).toEqual({ done: 1, skipped: [{ name: 'conversations', reason: 'exists', count: 1 }] })
  })

  it('a list that cannot be read, or a file that is gone, stops it; the log has no content', async () => {
    stage([talk('id-secret', { title: 'Title secret', messages: [says('user', 'secret')] })])
    engine.beforeGet = () => refuse(500, 'secret')
    expect((await stopped(write())).errorCode).toBe('importer.conversationsFailed')
    expect(engine.requests).toEqual([])
    engine.beforeGet = () => {}
    fs.rmSync(file)
    expect((await stopped(write())).errorCode).toBe('importer.conversationsFailed')
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret')
  })
})
