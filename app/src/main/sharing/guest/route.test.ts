// @vitest-environment node
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Handlers } from '../../../core/remote-handlers'
import { GUEST_TOOLS, GUEST_WAITING, type ChatEvent, type ServerRequest } from '../../../shared/chat'
import { decodeError } from '../../../shared/i18n/errors'
import { IPC } from '../../../shared/ipc'
import { remoteBot, remoteSession } from '../../../shared/sharing-guest'
import { broadcaster } from '../../broadcast-electron'
import { Connections } from './connections'
import { FakeClock, FakeHost, fakeBot, fakeOpened, HostError, settle, until } from './fake-host'
import { mentionsRemote, routeRemote } from './route'

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))

const box = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() }
const SHARE = fakeBot().share

let dir: string
let host: FakeHost
let clock: FakeClock
let connections: Connections
let sent: [string, ...unknown[]][]
let local: Record<string, ReturnType<typeof vi.fn>>
let routed: Handlers
let conn: string
/** The remote ids of the lent bot, and of its session s1. */
let bot: string
let s1: string

const codeOf = async (p: unknown): Promise<string | undefined> => Promise.resolve(p).then(() => undefined, (e) => decodeError(e)?.code)
const ask = async (ch: string, ...args: unknown[]): Promise<any> => routed[ch](...args)
const events = (): ChatEvent[] => sent.filter(([ch]) => ch === IPC.chatEvent).map(([, e]) => e as ChatEvent)
const requests = (): [string, ServerRequest][] => sent.filter(([ch]) => ch === IPC.chatRequest).map(([, s, r]) => [s as string, r as ServerRequest])
/** As the renderer does when it is told to load again. */
const again = (): Promise<any> => {
  void ask(IPC.chatClose, s1)
  return ask(IPC.chatOpen, s1, bot)
}
/** The calls about a conversation, in the order in which they reached the host. */
const looked = (): string[] => host.seen.map((x) => x.route.slice('POST /guest/rpc/'.length)).filter((x) => x === 'open' || x === 'close')
const state = (): string | undefined => connections.find(conn)?.state
/** What is pushed arrives in order: once this one is here, so is all before it. */
async function pushed(...list: unknown[]): Promise<void> {
  for (const p of list) host.push(p)
  const n = events().filter((e) => e.type === GUEST_WAITING).length
  host.push({ type: 'waiting', session: 's1', on: false })
  await until(() => events().filter((e) => e.type === GUEST_WAITING).length > n)
}
async function cutOff(): Promise<void> {
  await host.stop()
  await until(() => state() === 'connecting')
}
async function back(): Promise<void> {
  await host.listen()
  await connections.guestRetry(conn)
  await until(() => state() === 'live')
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-'))
  host = await FakeHost.start()
  clock = new FakeClock()
  sent = []
  connections = new Connections({
    userData: dir, secretBox: box, dev: true, clock, send: (ch, ...a) => void sent.push([ch, ...a]), saveFile: async () => null, onWake: () => {}
  })
  local = Object.fromEntries(Object.values(IPC).map((ch) => [ch, vi.fn(async () => 'local')]))
  routed = routeRemote(local as unknown as Handlers, connections)
  conn = (await connections.guestJoin(host.invite())).id
  host.answer(true)
  clock.advance(3000)
  await until(() => state() === 'live')
  bot = remoteBot(conn, SHARE)
  s1 = remoteSession(conn, 's1')
  host.sessions.set('s1', fakeOpened())
  sent.length = 0
})
afterEach(async () => {
  connections.close()
  await host.stop()
  fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('the wall', () => {
  const shapes = (id: string): unknown[][] => [
    [id], ['x', id], ['x', 'y', id], [null, undefined, 3, true, id], [[id]], [{ profile: id }], [{ a: [{ b: { c: [id] } }] }], ['x', { [id]: 1 }],
    [new Map([['a', id]])], [new Map([[id, 'a']])], [new Map([['a', { b: [id] }]])], [new Set([id])], [Object.assign([], { a: id })], [new String(id)]
  ]

  it('nothing remote reaches a local handler, whatever the call and wherever it is', async () => {
    const ids = [bot, s1, 'remote:x', 'remote:', 'remote:../../x', remoteSession('0000000000000000', 's1')].filter((x) => mentionsRemote(x))
    expect(ids.length).toBeGreaterThan(4)
    for (const ch of Object.values(IPC)) {
      if (ch === IPC.guestDownload) continue // that one is the connection's own
      for (const id of ids) for (const args of shapes(id)) await codeOf(routed[ch](...args))
      expect(local[ch], ch).not.toHaveBeenCalled()
    }
  }, 60_000)

  it('what is not for a remote bot is refused, and says so', async () => {
    for (const ch of [IPC.sessionDelete, IPC.sessionUpdate, IPC.chatSlash, IPC.chatContextBreakdown, IPC.chatImage, IPC.botAvatar, IPC.fsRead, IPC.copyText, IPC.signOut]) {
      expect(await codeOf(routed[ch](s1)), ch).toBe('guest.notHere')
    }
    // A local bot's call that only mentions one, too.
    expect(await codeOf(routed[IPC.chatOpen]('20261211_1', bot))).toBe('guest.notHere')
    expect(await codeOf(routed[IPC.chatCreate]('default', undefined, undefined, bot))).toBe('guest.notHere')
    expect(await codeOf(routed[IPC.sessions]({ profile: 'default', q: s1 }))).toBe('guest.notHere')
    expect(await codeOf(routed[IPC.chatOpen](remoteSession('0000000000000000', 's1'), bot))).toBe('guest.unknown')
    expect(await codeOf(routed[IPC.chatOpen]('remote:x', bot))).toBe('guest.unknown')
  })

  it('a download is asked of the connection', async () => {
    await routed[IPC.guestDownload](bot, 'a.pdf')
    expect(local[IPC.guestDownload]).toHaveBeenCalledWith(bot, 'a.pdf')
  })

  it('local calls reach the local handler with exactly the same arguments', async () => {
    const lists: unknown[][] = [[], ['x'], ['default', undefined, null, 5, { a: [1, new Map([['k', 'v']])] }], [new Uint8Array(5), 'a.png', 'default'], ['a message about remote: things'], ['remote: hi']]
    for (const ch of Object.values(IPC)) {
      for (const args of lists) {
        expect(await routed[ch](...args)).toBe('local')
        const got = local[ch].mock.lastCall!
        expect(got).toHaveLength(args.length)
        args.forEach((a, i) => expect(got[i]).toBe(a))
      }
    }
  })

  it('a handler that throws at once still does', () => {
    const boom = routeRemote({ 'nisso:x': () => { throw new Error('boom') } }, connections)
    expect(() => boom['nisso:x']('local')).toThrow('boom')
  })

  it('is not confused by a circle, depth, or much data', () => {
    const a: Record<string, unknown> = {}
    a.self = a
    expect(mentionsRemote(a)).toBe(false)
    let deep: unknown = s1
    for (let i = 0; i < 100_000; i++) deep = [deep]
    expect(mentionsRemote(deep)).toBe(true)
    const t = Date.now()
    expect(mentionsRemote([new Uint8Array(25 << 20), 'x'.repeat(5 << 20)])).toBe(false)
    expect(Date.now() - t).toBeLessThan(500)
  })
})

describe('chat', () => {
  it('lists the conversations of a lent bot', async () => {
    host.rpc.sessions = (share, offset) => [{ id: `s${offset}`, title: 'Address', preview: 'the start', lastActive: 1_700_000_000 }, { id: 'x', title: null, preview: null, lastActive: 9e99 }, { id: 'x', title: 'once more', preview: null, lastActive: 1 }].map((r) => ({ ...r, share }))
    const rows = await ask(IPC.sessions, { profile: bot, offset: 30 })
    expect(rows).toEqual([
      { id: remoteSession(conn, 's30'), title: 'Address', preview: 'the start', lastActive: 1_700_000_000, source: null, profile: bot },
      { id: remoteSession(conn, 'x'), title: null, preview: null, lastActive: null, source: null, profile: bot }
    ])
    expect(await ask(IPC.sessionsPage, { profile: bot, offset: 30 })).toEqual({ sessions: rows, state: 'ready' })
    expect(await ask(IPC.sessions, { profile: bot, q: 'ADDRESS' })).toHaveLength(1)
    expect(await ask(IPC.sessions, { profile: bot, automatic: true })).toEqual([])
    expect(await ask(IPC.sessions, { profile: bot, offset: 'x' })).toHaveLength(2)
  })

  it('opens one as the renderer knows it', async () => {
    const row = { id: 1, role: 'user', content: 'hello', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 }
    host.sessions.set('s1', fakeOpened({ title: 'Address', rows: [row], hasOlder: true, running: true, readOnly: true, waiting: true, pending: [{ id: 'q1', params: { question: 'Which one?', choices: ['a', 'b'] } }] }))
    expect(await ask(IPC.chatOpen, s1, bot)).toEqual({
      storedId: s1, profile: bot, title: 'Address', rows: [row], hasOlder: true, running: true, readOnly: 'oldRules', waiting: true, guestTools: false,
      pending: [{ id: remoteSession(conn, 's1/q1'), method: 'clarify', params: { questions: [{ qid: 'q1', question: 'Which one?', choices: ['a', 'b'] }] } }]
    })
    host.sessions.set('s1', fakeOpened())
    expect(await ask(IPC.chatOpen, s1, bot)).toMatchObject({ readOnly: false, waiting: false, pending: [] })
  })

  it('says whether the guest\'s own tools were on offer in it: when opened, and when the host tells it later', async () => {
    host.sessions.set('s1', fakeOpened({ guestTools: true }))
    expect(await ask(IPC.chatOpen, s1, bot)).toMatchObject({ guestTools: true })
    host.sessions.set('s1', fakeOpened())
    expect(await ask(IPC.chatOpen, s1, bot)).toMatchObject({ guestTools: false })
    await pushed({ type: 'guestTools', session: 's1' }, { type: 'guestTools', session: 's9' })
    expect(events().filter((e) => e.type === GUEST_TOOLS)).toEqual([{ storedId: s1, type: GUEST_TOOLS, payload: {} }])
  })

  it('older, create, interrupt, commands and usage', async () => {
    const row = { id: 7, role: 'assistant', content: 'x', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }
    host.rpc.older = (_s, offset) => ({ rows: [{ ...row, id: offset }], hasOlder: true })
    expect(await ask(IPC.chatOlder, s1, 200)).toEqual({ rows: [{ ...row, id: 200 }], hasOlder: true })
    const made = await ask(IPC.chatCreate, bot, 'title', 'model', '/tmp/cwd')
    expect(made).toMatchObject({ storedId: remoteSession(conn, 'new1'), profile: bot })
    const call = host.seen.filter((s) => s.route === 'POST /guest/rpc/create')[0]
    expect(JSON.parse(call.body)).toEqual({ args: [SHARE] })
    expect(await ask(IPC.chatInterrupt, s1)).toEqual({ status: 'interrupted' })
    expect(await ask(IPC.chatCommands, bot, s1)).toEqual([])
    expect(await ask(IPC.chatUsage, s1)).toEqual({ contextUsed: 0, contextMax: 0, input: 0, output: 0, reasoning: 0, calls: 0, compressions: 0 })
  })

  it('sends, steers, and shows how much is left of today', async () => {
    await ask(IPC.chatOpen, s1, bot)
    expect(await ask(IPC.chatSubmit, s1, 'hello')).toEqual({ status: 'streaming' })
    expect(connections.find(conn)!.view().bots[0].remaining).toBe(49)
    expect(await ask(IPC.chatSteer, s1, 'and more')).toEqual({ status: 'queued' })
    expect(connections.find(conn)!.view().bots[0].remaining).toBe(48)
    expect(host.submitted.map((x) => [x.session, x.text, x.files, x.steer])).toEqual([['s1', 'hello', [], false], ['s1', 'and more', [], true]])
    expect(new Set(host.submitted.map((x) => x.key)).size).toBe(2)
    await ask(IPC.chatSubmit, s1, 'hello')
    expect(host.submitted).toHaveLength(3)
  })

  it("the host's errors come out in words of ours", async () => {
    host.rpc.submit = () => { throw new HostError('limit') }
    expect(await codeOf(routed[IPC.chatSubmit](s1, 'x'))).toBe('guest.limit')
    await cutOff()
    for (const ch of [IPC.chatSubmit, IPC.chatOpen, IPC.chatOlder, IPC.chatSteer, IPC.chatInterrupt]) expect(await codeOf(routed[ch](s1, 'x')), ch).toBe('guest.unreachable')
    expect(await codeOf(routed[IPC.chatClose](s1))).toBeUndefined()
  })

  it('uploads, and sends only what was uploaded there', async () => {
    const up = await ask(IPC.chatUpload, new Uint8Array([1, 2, 3]), 'kép.png', bot)
    expect(up).toEqual({ path: 'feltoltes/kép.png', size: 3 })
    expect([...host.files.get(`${SHARE}/feltoltes/kép.png`)!]).toEqual([1, 2, 3])
    await ask(IPC.chatSubmit, s1, 'look', [up.path])
    expect(host.submitted[0].files).toEqual(['feltoltes/kép.png'])
    // A file picked for a bot of this machine: not even its path goes out.
    expect(await codeOf(routed[IPC.chatSubmit](s1, 'look', ['/Users/anna/secret.pdf']))).toBe('guest.notFound')
    expect(JSON.stringify(host.seen)).not.toContain('secret.pdf')
    expect(await codeOf(routed[IPC.chatUpload]('x', 'a', bot))).toBe('common.emptyFile')
  })
})

describe('what the host pushes', () => {
  it('comes out as chat events and requests, only to the windows', async () => {
    const all = vi.spyOn(broadcaster, 'send')
    const phone = vi.fn()
    broadcaster.addSink(phone)
    await ask(IPC.chatOpen, s1, bot)
    await pushed(
      { type: 'chat', session: 's1', event: { type: 'message.delta', payload: { text: 'sz', offset: 0, segment: 1 }, seq: 4 } },
      { type: 'question', session: 's1', question: { id: 'q1', params: { questions: [{ id: 'a', question: 'Mi?' }] } } },
      { type: 'chat', session: 's1', event: { type: 'request.cancel', payload: { id: 'q1' } } },
      { type: 'waiting', session: 's1', on: true },
      { type: 'waiting', session: 's1', on: false, unanswered: true }
    )
    const q = remoteSession(conn, 's1/q1')
    expect(events().slice(0, 4)).toEqual([
      { storedId: s1, type: 'message.delta', payload: { text: 'sz', offset: 0, segment: 1 }, seq: 4 },
      { storedId: s1, type: 'request.cancel', payload: { id: q } },
      { storedId: s1, type: GUEST_WAITING, payload: { on: true } },
      { storedId: s1, type: GUEST_WAITING, payload: { on: false, unanswered: true } }
    ])
    expect(requests()).toEqual([[s1, { id: q, method: 'clarify', params: { questions: [{ qid: 'q1', question: 'Mi?', choices: [] }] } }]])
    expect(all).not.toHaveBeenCalled()
    expect(phone).not.toHaveBeenCalled()
  })

  it('of a conversation nobody looks at does not', async () => {
    await ask(IPC.chatOpen, s1, bot)
    await ask(IPC.chatOpen, s1, bot) // a second column
    await pushed({ type: 'chat', session: 'other', event: { type: 'message.start', payload: {} } })
    expect(events().filter((e) => e.type === 'message.start')).toEqual([])
    await ask(IPC.chatClose, s1)
    await pushed({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    expect(events().filter((e) => e.type === 'message.start')).toHaveLength(1)
    expect(host.routes('POST /guest/rpc/close')).toBe(0)
    await ask(IPC.chatClose, s1)
    expect(host.routes('POST /guest/rpc/close')).toBe(1)
    const n = sent.length
    host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    await settle()
    expect(sent.length).toBe(n)
  })

  it('a conversation that the engine gave a new id stays the one on screen', async () => {
    host.rpc.open = () => fakeOpened({ id: 's2' })
    await ask(IPC.chatOpen, s1, bot)
    host.push({ type: 'chat', session: 's2', event: { type: 'message.start', payload: {} } })
    await until(() => events().length)
    expect(events()[0].storedId).toBe(s1)
  })

  it("a host's many questions do not push out another host's", async () => {
    const other = await FakeHost.start()
    try {
      const b = (await connections.guestJoin(other.invite())).id
      other.answer(true)
      clock.advance(3000)
      await until(() => connections.find(b)?.state === 'live')
      host.sessions.set('s1', fakeOpened({ pending: [{ id: 'q', params: { questions: [{ id: 'a', question: 'Mi?' }] } }] }))
      other.sessions.set('s1', fakeOpened())
      await ask(IPC.chatOpen, s1, bot)
      await ask(IPC.chatOpen, remoteSession(b, 's1'), remoteBot(b, SHARE))
      for (let i = 0; i < 600; i++) other.push({ type: 'question', session: 's1', question: { id: `x${i}`, params: { questions: [{ id: 'a', question: 'Mi?' }] } } })
      await until(() => requests().length === 100)
      await settle()
      expect(requests()).toHaveLength(100)
      await ask(IPC.chatRespond, remoteSession(conn, 's1/q'), { answers: { q1: 'yes' }, outcome: 'submitted' })
      expect(host.answered).toHaveLength(1)
      // But its own are capped: a hundred open ones in a conversation.
      expect(await codeOf(routed[IPC.chatRespond](remoteSession(b, 's1/x599'), {}))).toBe('chat.notActive')
      await ask(IPC.chatRespond, remoteSession(b, 's1/x0'), { answers: { q1: 'yes' }, outcome: 'submitted' })
      expect(other.answered).toHaveLength(1)
    } finally {
      await other.stop()
    }
  })

  it('an answer to a question finds its host', async () => {
    host.sessions.set('s1', fakeOpened({ pending: [{ id: 'q1', params: { questions: [{ id: 'a', question: 'Mi?' }] } }, { id: 'q1', params: {} }] }))
    expect((await ask(IPC.chatOpen, s1, bot)).pending).toHaveLength(1)
    await ask(IPC.chatRespond, remoteSession(conn, 's1/q1'), { answers: { q1: 'yes' }, outcome: 'submitted' })
    expect(host.answered).toEqual([{ session: 's1', question: 'q1', answer: { answers: { a: 'yes' }, outcome: 'submitted' } }])
    await ask(IPC.chatOpen, s1, bot)
    host.rpc.respond = () => { throw new HostError('notFound') }
    expect(await codeOf(routed[IPC.chatRespond](remoteSession(conn, 's1/q1'), {}))).toBe('chat.notActive')
    expect(await codeOf(routed[IPC.chatRespond](remoteSession(conn, 'q1'), {}))).toBe('chat.notActive')
  })
})

describe('a host that pushes without end', () => {
  const chat = (type: string, payload: object = {}) => ({ type: 'chat', session: 's1', event: { type, payload } })
  const count = (type: string): number => events().filter((e) => e.type === type).length
  const delta = chat('message.delta', { text: 'x' })
  /** All of these arrived at this machine. */
  const arrived = async (list: object[]): Promise<void> => {
    let n = 0
    connections.onPush(() => void n++)
    for (let i = 0; i < list.length; i += 1000) {
      for (const p of list.slice(i, i + 1000)) host.push(p)
      await until(() => n >= Math.min(i + 1000, list.length))
    }
  }
  beforeEach(async () => {
    await ask(IPC.chatOpen, s1, bot)
    sent.length = 0
  })

  it('is heard no more, and the conversation is loaded again, once a minute', async () => {
    const big = chat('message.delta', { text: 'x'.repeat(200_000) })
    await arrived(Array.from({ length: 60 }, () => big))
    expect(count('message.delta')).toBeGreaterThan(10)
    expect(count('message.delta')).toBeLessThan(45)
    expect(count('resync')).toBe(1)
    await again()
    sent.length = 0
    await arrived([delta])
    expect(count('message.delta')).toBe(1)
    await arrived(Array.from({ length: 60 }, () => big))
    expect(count('message.delta')).toBeLessThan(45)
    expect(count('resync')).toBe(0)
    clock.advance(60_000)
    expect(count('resync')).toBe(1)
  })

  it('a long answer is heard to its end, and nothing is loaded again for it', async () => {
    await arrived([chat('message.start'), ...Array.from({ length: 15_000 }, () => delta)])
    for (let i = 0; i < 100; i++) await arrived([chat('tool.complete', { tool_id: `${i}`, name: 'x', result: 'x'.repeat(40_000) })])
    await arrived([chat('message.complete', { text: 'done' })])
    expect(count('message.delta')).toBe(15_000)
    expect(count('tool.complete')).toBe(100)
    expect(count('message.complete')).toBe(1)
    expect(count('resync')).toBe(0)
    clock.advance(60_000)
    expect(count('resync')).toBe(0)
  }, 30_000)

  const flood = Array.from({ length: 60 }, () => chat('message.delta', { text: 'x'.repeat(200_000) }))

  it('that does so while it is being loaded is heard again after another load', async () => {
    let answer: http.ServerResponse | undefined
    host.raw.set('POST /guest/rpc/open', (q, r) => {
      q.resume()
      answer = r
    })
    const p = again()
    await until(() => answer)
    await arrived(flood)
    host.raw.clear()
    answer!.end(JSON.stringify({ ok: true, value: fakeOpened() }))
    await p
    sent.length = 0 // a view that loads pays no heed
    await until(() => count('resync') === 1)
    await again()
    await arrived([delta])
    expect(count('message.delta')).toBe(1)
  })

  it('a second view that opens does not take away the load that the first one waits for', async () => {
    await arrived(flood)
    await again()
    await arrived(flood)
    sent.length = 0
    await ask(IPC.chatOpen, s1, bot)
    clock.advance(60_000)
    expect(count('resync')).toBe(1)
  })

  it('that says "load again" all the time is obeyed once a minute, and the last time too', async () => {
    await arrived(Array.from({ length: 50 }, () => chat('resync')))
    expect(count('resync')).toBe(1)
    clock.advance(59_000)
    expect(count('resync')).toBe(1)
    clock.advance(1000)
    expect(count('resync')).toBe(2)
    clock.advance(300_000)
    expect(count('resync')).toBe(2)
  })

  it('nor does saying so during every load make it load without end', async () => {
    host.rpc.open = () => {
      host.push(chat('resync'))
      return fakeOpened()
    }
    let loads = 0
    for (; loads < 10; loads++) {
      await again()
      const n = sent.length
      await settle(40)
      // A view only loads again when it is told so after its load.
      if (!sent.slice(n).some(([, e]) => (e as ChatEvent).type === 'resync')) break
    }
    expect(loads).toBeLessThanOrEqual(1)
  })
})

describe('a load that is too long', () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, role: 'user', content: 'x'.repeat(100_000), tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }))

  it('gives the newest, and says that there are older ones', async () => {
    host.sessions.set('s1', fakeOpened({ rows: rows(1, 60) as never }))
    const o = await ask(IPC.chatOpen, s1, bot)
    expect(o.hasOlder).toBe(true)
    expect(o.rows.at(-1).id).toBe(60)
    expect(o.rows.length).toBeLessThan(25)
    host.rpc.older = () => ({ rows: rows(1, 60 - o.rows.length) as never, hasOlder: false })
    const p = await ask(IPC.chatOlder, s1, o.rows.length)
    expect(p.hasOlder).toBe(true)
    expect(p.rows.at(-1).id).toBe(60 - o.rows.length)
  })
})

describe('a connection that breaks', () => {
  it('comes back: every open conversation is told to load again, and gets its events', async () => {
    const s2 = remoteSession(conn, 's2')
    host.sessions.set('s2', fakeOpened({ id: 's2' }))
    await ask(IPC.chatOpen, s1, bot)
    await ask(IPC.chatOpen, s2, bot)
    await ask(IPC.chatClose, s2)
    await cutOff()
    await back()
    expect(events()).toEqual([{ storedId: s1, type: 'resync', payload: {} }])
    host.sessions.set('s1', fakeOpened({ running: true }))
    expect(await again()).toMatchObject({ running: true })
    await pushed({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    expect(events().some((e) => e.type === 'message.start')).toBe(true)
    // That was no second view: one close is enough.
    await ask(IPC.chatClose, s1)
    expect(host.routes('POST /guest/rpc/close')).toBe(2)
  })

  it('closing one view of a conversation never cuts off another, whatever the host says meanwhile', async () => {
    await ask(IPC.chatOpen, s1, bot)
    let answer = (): void => {}
    host.raw.set('POST /guest/rpc/open', (q, r) => {
      q.resume()
      answer = () => r.end(JSON.stringify({ ok: true, value: fakeOpened() }))
    })
    const second = ask(IPC.chatOpen, s1, bot) // a second column, whose answer is slow
    await until(() => host.routes('POST /guest/rpc/open') === 2)
    for (let i = 0; i < 5; i++) host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } })
    await until(() => events().filter((e) => e.type === 'resync').length === 5)
    host.raw.clear()
    answer()
    await second
    await ask(IPC.chatClose, s1)
    await pushed({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    expect(events().filter((e) => e.type === 'message.start')).toHaveLength(1)
    expect(host.routes('POST /guest/rpc/close')).toBe(0)
  })

  it('an open whose answer is older than a resync is asked once more', async () => {
    let answer = (): void => {}
    host.raw.set('POST /guest/rpc/open', (q, r) => {
      q.resume()
      answer = () => r.end(JSON.stringify({ ok: true, value: fakeOpened() }))
    })
    const p = ask(IPC.chatOpen, s1, bot)
    await until(() => host.routes('POST /guest/rpc/open') === 1)
    host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } })
    await until(() => events().length)
    host.raw.clear()
    host.sessions.set('s1', fakeOpened({ running: true }))
    answer()
    expect(await p).toMatchObject({ running: true })
  })

  describe('an open that has to be asked once more', () => {
    /** The first answer comes when it is told to, the second is a failure. */
    async function twice(during: () => void) {
      const answers: http.ServerResponse[] = []
      host.raw.set('POST /guest/rpc/open', (q, r) => {
        q.resume()
        answers.push(r)
      })
      const p = ask(IPC.chatOpen, s1, bot)
      await until(() => answers.length === 1)
      host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } })
      await until(() => events().length)
      answers[0].end(JSON.stringify({ ok: true, value: fakeOpened({ title: 'first' }) }))
      await until(() => answers.length === 2)
      sent.length = 0
      during()
      return { p, second: answers[1] }
    }

    it('shows the first answer if that fails, and is told to load again', async () => {
      const { p, second } = await twice(() => {})
      second.end(JSON.stringify({ ok: false, error: 'busy' }))
      expect(await p).toMatchObject({ title: 'first' })
      expect(events()).toEqual([]) // not before its answer: a view that loads pays no heed
      await until(() => events().length)
      expect(events()).toEqual([{ storedId: s1, type: 'resync', payload: {} }])
      // And only once.
      host.raw.set('POST /guest/rpc/open', (q, r) => { q.resume(); r.end(JSON.stringify({ ok: false, error: 'busy' })) })
      expect(await codeOf(again())).toBe('guest.busy')
      await settle()
      expect(events()).toHaveLength(1)
    })

    it('is told of what was missed during the second one too', async () => {
      const { p, second } = await twice(() => host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } }))
      await until(() => events().length === 1)
      second.end(JSON.stringify({ ok: true, value: fakeOpened({ title: 'second' }) }))
      expect(await p).toMatchObject({ title: 'second' })
      await until(() => events().length === 2)
      expect(events()[1]).toEqual({ storedId: s1, type: 'resync', payload: {} })
    })

    it('a host that goes away meanwhile says so when it is back', async () => {
      const { p } = await twice(() => {})
      await cutOff()
      expect(await p).toMatchObject({ title: 'first' })
      await settle()
      expect(events()).toEqual([])
      host.raw.clear()
      await back()
      expect(events()).toEqual([{ storedId: s1, type: 'resync', payload: {} }])
    })
  })

  it('opened and closed and opened: the host hears it in that order, and the last one wins', async () => {
    const answers: (() => void)[] = []
    host.raw.set('POST /guest/rpc/open', (q, r) => {
      q.resume()
      answers.push(() => r.end(JSON.stringify({ ok: true, value: fakeOpened() })))
    })
    const first = ask(IPC.chatOpen, s1, bot)
    await until(() => answers.length)
    const closed = ask(IPC.chatClose, s1)
    const second = ask(IPC.chatOpen, s1, bot)
    await settle()
    expect(looked()).toEqual(['open'])
    answers[0]()
    await until(() => answers.length === 2)
    answers[1]()
    await Promise.all([first, closed, second])
    expect(looked()).toEqual(['open', 'open'])
    await pushed({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    expect(events().filter((e) => e.type === 'message.start')).toHaveLength(1)

    // And the other way round: closed for good while it is being opened.
    const third = ask(IPC.chatOpen, s1, bot)
    await until(() => answers.length === 3)
    const gone = [ask(IPC.chatClose, s1), ask(IPC.chatClose, s1)]
    answers[2]()
    await Promise.all([third, ...gone])
    expect(looked()).toEqual(['open', 'open', 'open', 'close'])
  })

  it('a close that is slow does not close what was opened after it', async () => {
    await ask(IPC.chatOpen, s1, bot)
    let answer = (): void => {}
    host.raw.set('POST /guest/rpc/close', (q, r) => {
      q.resume()
      answer = () => r.end(JSON.stringify({ ok: true, value: null }))
    })
    const closed = ask(IPC.chatClose, s1)
    await until(() => host.routes('POST /guest/rpc/close') === 1)
    const opened = ask(IPC.chatOpen, s1, bot)
    await settle()
    expect(looked()).toEqual(['open', 'close'])
    answer()
    await Promise.all([closed, opened])
    expect(looked()).toEqual(['open', 'close', 'open'])
    await pushed({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    expect(events().filter((e) => e.type === 'message.start')).toHaveLength(1)
  })

  describe('a message that is not known to have arrived', () => {
    const lose = async (text: string): Promise<void> => {
      host.raw.set('POST /guest/rpc/submit', (q) => {
        const chunks: Buffer[] = []
        q.on('data', (c) => chunks.push(c))
        q.on('end', () => {
          void host.rpc.submit(...(JSON.parse(Buffer.concat(chunks).toString()).args as Parameters<typeof host.rpc.submit>))
          q.socket.destroy()
        })
      })
      let code: string | undefined
      void codeOf(routed[IPC.chatSubmit](s1, text)).then((c) => (code = c))
      for (let i = 0; i < 20 && !code; i++) {
        await settle(30)
        host.push({ type: 'ping' })
        await settle(10)
        clock.advance(10_000)
      }
      expect(code).toBe('guest.unreachable')
      host.raw.clear()
      expect(host.submitted).toHaveLength(1)
    }

    it('is another one once the conversation was loaded again', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('yes')
      await again()
      await ask(IPC.chatSubmit, s1, 'yes')
      expect(host.submitted).toHaveLength(2)
    })

    it('is another one once the bot has answered', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('yes')
      await pushed({ type: 'chat', session: 's1', event: { type: 'message.complete', payload: { text: 'good' } } })
      await ask(IPC.chatSubmit, s1, 'yes')
      expect(host.submitted).toHaveLength(2)
    })
  })

  describe('a message into a running turn that is not known to have arrived', () => {
    /** The host does it, or not, and nobody hears. */
    async function lose(text: string, arrives = true): Promise<void> {
      const real = host.rpc.steer
      host.raw.set('POST /guest/rpc/steer', (q) => {
        const chunks: Buffer[] = []
        q.on('data', (c) => chunks.push(c))
        q.on('end', () => {
          if (arrives) void real(...(JSON.parse(Buffer.concat(chunks).toString()).args as Parameters<typeof real>))
          q.socket.destroy()
        })
      })
      let code: string | undefined
      void codeOf(routed[IPC.chatSteer](s1, text)).then((c) => (code = c))
      for (let i = 0; i < 20 && !code; i++) {
        await settle(30)
        host.push({ type: 'ping' })
        await settle(10)
        clock.advance(10_000)
      }
      expect(code).toBe('guest.unreachable')
      host.raw.clear()
    }
    const texts = (): string[] => host.submitted.map((x) => x.text)

    it('goes out once when it is sent again, though the conversation was loaded, the turn ended, and others were sent', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('quickly')
      await again()
      await pushed({ type: 'chat', session: 's1', event: { type: 'message.complete', payload: { text: 'good' } } })
      await ask(IPC.chatSubmit, s1, 'else')
      expect(await ask(IPC.chatSteer, s1, 'quickly')).toEqual({ status: 'queued' })
      expect(texts()).toEqual(['quickly', 'else'])
      // Then it is known: the same text is another one.
      await ask(IPC.chatSteer, s1, 'quickly')
      expect(texts()).toEqual(['quickly', 'else', 'quickly'])
    })

    const said = (...list: string[]) => list.map((content, i) => ({ id: i + 1, role: 'user', content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }))

    it('is another one once the conversation, loaded again, shows it', async () => {
      host.sessions.set('s1', fakeOpened({ rows: said('quickly') as never }))
      await ask(IPC.chatOpen, s1, bot)
      await lose('quickly')
      host.sessions.set('s1', fakeOpened({ rows: said('quickly', 'quickly') as never }))
      await again()
      await ask(IPC.chatSubmit, s1, 'quickly')
      expect(host.submitted.map((x) => [x.text, x.steer])).toEqual([['quickly', true], ['quickly', false]])
    })

    it('but not because the same was said before, or since', async () => {
      host.sessions.set('s1', fakeOpened({ rows: said('quickly') as never }))
      await ask(IPC.chatOpen, s1, bot)
      await ask(IPC.chatSubmit, s1, 'quickly')
      await lose('quickly')
      host.sessions.set('s1', fakeOpened({ rows: said('quickly', 'quickly') as never }))
      await again()
      await ask(IPC.chatSteer, s1, 'quickly')
      expect(texts()).toEqual(['quickly', 'quickly'])
    })

    it('once too when no turn runs any more, so that it is sent as an ordinary one', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('quickly')
      sent.length = 0
      expect(await ask(IPC.chatSubmit, s1, 'quickly')).toEqual({ status: 'queued' })
      expect(texts()).toEqual(['quickly'])
      // Its answer may be there already: the view looks.
      await until(() => events().some((e) => e.type === 'resync'))
      await ask(IPC.chatSubmit, s1, 'quickly')
      expect(texts()).toEqual(['quickly', 'quickly'])
    })

    it('one that had not arrived goes out as an ordinary one', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('quickly', false)
      host.rpc.steer = () => ({ status: 'rejected', remaining: 50 })
      expect(await ask(IPC.chatSubmit, s1, 'quickly')).toEqual({ status: 'streaming' })
      expect(host.submitted).toMatchObject([{ text: 'quickly', steer: false }])
    })

    it('a host that refuses it as such gets it as an ordinary one', async () => {
      await ask(IPC.chatOpen, s1, bot)
      await lose('quickly', false)
      host.rpc.steer = () => { throw new HostError('notFound') }
      expect(await ask(IPC.chatSubmit, s1, 'quickly')).toEqual({ status: 'streaming' })
      expect(texts()).toEqual(['quickly'])
    })
  })

  it('a conversation that could not be opened is, when it comes back', async () => {
    await cutOff()
    expect(await codeOf(routed[IPC.chatOpen](s1, bot))).toBe('guest.unreachable')
    await back()
    expect(events()).toEqual([{ storedId: s1, type: 'resync', payload: {} }])
  })

  it('an open that was under way when it broke, and failed only after it was back, is asked again', async () => {
    let n = 0
    host.raw.set('POST /guest/rpc/open', (q, r) => {
      if (n++ > 0) return void r.end(JSON.stringify({ ok: true, value: fakeOpened() }))
      q.socket.destroy()
    })
    expect(await ask(IPC.chatOpen, s1, bot)).toMatchObject({ storedId: s1 })
    expect(n).toBe(2)
  })

  it('a message whose answer was lost is sent again with the same key, so the bot gets it once', async () => {
    await ask(IPC.chatOpen, s1, bot)
    const real = host.rpc.submit
    let lose = 2
    host.raw.set('POST /guest/rpc/submit', (q, r) => {
      const chunks: Buffer[] = []
      q.on('data', (c) => chunks.push(c))
      q.on('end', async () => {
        const value = await real(...(JSON.parse(Buffer.concat(chunks).toString()).args as Parameters<typeof real>))
        if (lose-- > 0) return void q.socket.destroy() // it did it, but nobody hears
        r.end(JSON.stringify({ ok: true, value }))
      })
    })
    let done: unknown
    void ask(IPC.chatSubmit, s1, 'hello').then((v) => (done = v))
    for (let i = 0; i < 10 && !done; i++) {
      await settle(30)
      clock.advance(1000)
    }
    await until(() => done)
    expect(done).toEqual({ status: 'streaming' })
    expect(host.submitted.map((x) => x.text)).toEqual(['hello'])
    expect(host.routes('POST /guest/rpc/submit')).toBe(3)
  })

  it('waits for the host to come back before it sends again', async () => {
    host.raw.set('POST /guest/rpc/submit', (q) => void q.socket.destroy())
    const p = ask(IPC.chatSubmit, s1, 'hello')
    await until(() => host.routes('POST /guest/rpc/submit') === 1)
    await cutOff()
    host.raw.clear()
    clock.advance(1000)
    await settle()
    expect(host.submitted).toEqual([])
    await back()
    expect(await p).toEqual({ status: 'streaming' })
    expect(host.submitted).toHaveLength(1)
  })

  it('gives up after two minutes; the same message sent by hand then has the same key, another one its own', async () => {
    const keys: string[] = []
    host.raw.set('POST /guest/rpc/submit', (q) => {
      const chunks: Buffer[] = []
      q.on('data', (c) => chunks.push(c))
      q.on('end', () => {
        keys.push(JSON.parse(Buffer.concat(chunks).toString()).args[3])
        q.socket.destroy()
      })
    })
    const failed = async (text: string): Promise<void> => {
      let code: string | undefined
      void codeOf(routed[IPC.chatSubmit](s1, text)).then((c) => (code = c))
      for (let i = 0; i < 20 && !code; i++) {
        await settle(30)
        host.push({ type: 'ping' })
        await settle(10)
        clock.advance(10_000)
      }
      expect(code).toBe('guest.unreachable')
    }
    await failed('hello')
    expect(keys.length).toBeGreaterThan(2)
    expect(new Set(keys).size).toBe(1)
    host.raw.clear()
    await ask(IPC.chatSubmit, s1, 'hello')
    expect(host.submitted.map((x) => x.key)).toEqual([keys[0]])
    await ask(IPC.chatSubmit, s1, 'hello')
    expect(host.submitted).toHaveLength(2)
  })

  it('a message that failed for another reason is not sent again', async () => {
    let n = 0
    host.rpc.submit = () => { n++; throw new HostError('busy') }
    expect(await codeOf(routed[IPC.chatSubmit](s1, 'hello'))).toBe('guest.busy')
    expect(n).toBe(1)
  })

  it('a host that was forgotten is gone, and what waited for it fails', async () => {
    await ask(IPC.chatOpen, s1, bot)
    host.raw.set('POST /guest/rpc/submit', () => {})
    const p = codeOf(routed[IPC.chatSubmit](s1, 'hello'))
    await until(() => host.routes('POST /guest/rpc/submit') === 1)
    await connections.guestForget(conn)
    clock.advance(1000)
    expect(await p).toBe('guest.unreachable')
    expect(await codeOf(routed[IPC.chatOpen](s1, bot))).toBe('guest.unknown')
  })
})

it('works with the local engine off: no local handler is asked anything', async () => {
  for (const f of Object.values(local)) f.mockRejectedValue(new Error('the engine is off'))
  await ask(IPC.sessions, { profile: bot })
  await ask(IPC.chatOpen, s1, bot)
  await ask(IPC.chatSubmit, s1, 'hello')
  await pushed({ type: 'chat', session: 's1', event: { type: 'message.complete', payload: { text: 'hello' } } })
  expect(events()[0].payload).toEqual({ text: 'hello' })
  for (const [ch, f] of Object.entries(local)) expect(f, ch).not.toHaveBeenCalled()
})
