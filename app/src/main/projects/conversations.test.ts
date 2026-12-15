// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import { ChatService } from '../chat/service'
import { EngineHttpError } from '../engine-api/http'
import { StateFile } from '../state-file'
import { ProjectsService, type ProjectsDeps } from './service'
import { ProjectStore } from './store'

let tmp: string
beforeEach(() => void (tmp = mkdtempSync(join(os.tmpdir(), 'projects-talks-'))))
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(tmp, { recursive: true, force: true })
})

interface Row {
  id: string
  parent_session_id: string | null
  end_reason: string | null
  source: string
  last_active: number
  _branched_from?: string
  _reset_from?: string
  model_config?: string
  /** Where the chat runs; `/new` copies it. */
  origin_json?: string
}

/** The session routes of the pinned engine (hermes_cli/web_routers/sessions.py), over the rows of one bot. */
function fakeEngine(pageSize = 50) {
  const rows: Row[] = []
  const find = (id: string) => rows.find((r) => r.id === id)
  const delegated = (r: Row) => !!r.model_config?.includes('_delegate_from')
  const nextOf = (id: string) => (find(id)?.end_reason === 'compression' ? rows.find((r) => r.parent_session_id === id && !r._branched_from && !r._reset_from && !delegated(r)) : undefined)
  /** The engine's receipts: every id of a local chat, /new included (_store/local.py). */
  const locals: string[][] = []
  const localOf = (id: string) => locals.find((l) => l.includes(id))
  const isLegacyBranch = (r: Row) => !delegated(r) && find(r.parent_session_id ?? '')?.end_reason === 'branched'
  const isPutAway = (r: Row) => !!localOf(r.id)?.slice(localOf(r.id)!.indexOf(r.id)).some((x) => find(x)?.end_reason === 'session_reset')
  const chain = (id: string): string[] => {
    const n = nextOf(id)
    return n ? [id, ...chain(n.id)] : [id]
  }
  const get = vi.fn(async (path: string, q: Record<string, unknown> = {}): Promise<any> => {
    if (path === '/api/sessions') {
      const roots = rows.filter((r) => (!r.parent_session_id || r._branched_from || r._reset_from || isLegacyBranch(r)) && !isPutAway(r) && !String(q.exclude_sources).split(',').includes(r.source))
      const listed = roots.map(({ model_config: _m, ...r }) => {
        const ids = chain(r.id)
        const tip = find(ids[ids.length - 1])!
        const local = localOf(r.id)
        if (local && local.length > 1) return { ...r, ...(ids.length > 1 ? { id: tip.id, last_active: tip.last_active, _lineage_root_id: r.id } : {}), _lineage_ids: local }
        return ids.length > 1 ? { ...r, id: tip.id, end_reason: tip.end_reason, last_active: tip.last_active, _lineage_root_id: r.id, _lineage_ids: ids } : r
      })
      return { sessions: listed.sort((a, b) => b.last_active - a.last_active).slice(0, pageSize) }
    }
    if (path === '/api/sessions/search') return { results: rows.filter((r) => r.id === q.q).map((r) => ({ session_id: chain(r.id).pop() })) }
    const r = find(decodeURIComponent(path.replace('/api/sessions/', '')))
    if (!r) throw new EngineHttpError(404, '')
    return { ...r, profile: 'neo' }
  })
  const send = vi.fn(async (_method: string, path: string) => {
    const id = path.replace('/api/sessions/', '')
    const all = rows.filter((r) => chain(r.id).includes(id) || chain(id).includes(r.id) || localOf(id)?.includes(r.id)).map((r) => r.id)
    for (const x of all) rows.splice(rows.indexOf(find(x)!), 1)
    return { ok: true, deleted_ids: all }
  })
  let clock = 100
  const add = (id: string, o: Partial<Row> = {}) => {
    rows.push({ id, parent_session_id: null, end_reason: null, source: 'gui', last_active: ++clock, ...o })
  }
  return {
    get, send, add, find,
    /** The engine goes on under `to`; the marks of the old row are copied. */
    compress(from: string, to: string) {
      const r = find(from)!
      r.end_reason = 'compression'
      add(to, { parent_session_id: from, ...(r._branched_from ? { _branched_from: r._branched_from } : {}), ...(r._reset_from && !localOf(from) ? { _reset_from: r._reset_from } : {}), ...(r.origin_json ? { origin_json: r.origin_json } : {}), ...(r.model_config ? { model_config: r.model_config } : {}), source: r.source })
      localOf(from)?.push(to)
    },
    /** A chat of this machine's own (`local`), which stays one conversation after /new. */
    addLocal(id: string, o: Partial<Row> = {}) {
      add(id, { origin_json: JSON.stringify({ platform: 'local', chat_id: id }), ...o })
      locals.push([id])
    },
    reset(from: string, to: string) {
      const r = find(from)!
      r.end_reason = 'session_reset'
      add(to, { parent_session_id: from, _reset_from: from, source: r.source, ...(r.origin_json ? { origin_json: r.origin_json } : {}) })
      localOf(from)?.push(to)
    },
    branch: (from: string, to: string) => add(to, { parent_session_id: from, _branched_from: from }),
    subagent: (from: string, to: string) => add(to, { parent_session_id: from, source: 'subagent', model_config: JSON.stringify({ _delegate_from: from }) }),
    reads: () => get.mock.calls.filter(([p]) => p !== '/api/sessions').length
  }
}

async function make(pageSize?: number) {
  const engine = fakeEngine(pageSize)
  const inbox: InboxItem[] = []
  const file = new StateFile(join(tmp, 'nisso-projects.json'))
  const store = new ProjectStore(file)
  const start = (s = store) => {
    const chat = new ChatService(engine as never, { items: () => [], upsertExternal: vi.fn(() => true), resolve: vi.fn() })
    const svc = new ProjectsService({
      store: s,
      home: { profiles: async () => [{ name: 'neo', displayName: 'neo' }], boards: async () => [] },
      cron: { cronJobs: async () => [] },
      chat,
      http: engine,
      inbox: { items: () => inbox },
      apps: () => null,
      docs: { root: () => null, home: tmp }
    } as unknown as ProjectsDeps)
    return { chat, svc }
  }
  const { chat, svc } = start()
  const id = (await svc.create({ name: 'Shop' })).id
  const other = (await svc.create({ name: 'Other' })).id
  const link = (sid: string, to: string | null) => svc.link({ kind: 'session', key: `neo/${sid}` }, to)
  const state = (sid: string) => store.linkState({ kind: 'session', key: `neo/${sid}` })
  const ids = async (p: string | null, s = svc) => (await s.items(p)).sessions.map((x) => x.id)
  const view = async (p = id, s = svc) => (await s.state()).projects.find((x) => x.id === p)!
  return { engine, inbox, file, store, start, chat, svc, id, other, link, state, ids, view }
}

describe('a compressed conversation', () => {
  it('stays in its project under its new id, and is listed and counted once', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    expect(await m.svc.sessionProject('neo', 's2')).toBe(m.id)
    expect(m.state('s2')).toBe(m.id)
    expect(await m.ids(m.id)).toEqual(['s2'])
    expect((await m.view()).counts.sessions).toBe(1)
    expect(await m.ids(null)).toEqual([])
  })

  it('is recognised on the newest page without another read', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    m.engine.compress('s2', 's3')
    m.engine.get.mockClear()
    expect((await m.view()).counts.sessions).toBe(1)
    expect(await m.ids(m.id)).toEqual(['s3'])
    expect(m.engine.reads()).toBe(0)
    expect([m.state('s2'), m.state('s3')]).toEqual([m.id, m.id])
  })

  it('is one row too when it is too old for the newest page, and is not looked for again', async () => {
    const m = await make(1)
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    await m.svc.sessionProject('neo', 's2')
    m.engine.add('new')
    // As after a restart: only the links are left.
    const { svc } = m.start(new ProjectStore(m.file))
    expect(await m.ids(m.id, svc)).toEqual(['s2'])
    expect((await m.view(m.id, svc)).counts.sessions).toBe(1)
    m.engine.get.mockClear()
    expect(await m.ids(m.id, svc)).toEqual(['s2'])
    expect(m.engine.reads()).toBe(1)
  })

  it('finds its continuation when only the old id is linked and neither is on the page', async () => {
    const m = await make(1)
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    m.engine.add('new')
    expect(await m.ids(m.id)).toEqual(['s2'])
    expect(m.state('s2')).toBe(m.id)
  })

  it.each(['s1', 's2', 's3'])('is moved and taken out under all its ids when asked by %s', async (by) => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    await m.svc.sessionProject('neo', 's2')
    m.engine.compress('s2', 's3')
    await m.link(by, m.other)
    expect(['s1', 's2', 's3'].map(m.state)).toEqual([m.other, m.other, m.other])
    await m.link(by, null)
    expect(['s1', 's2', 's3'].map(m.state)).toEqual([null, null, null])
    m.engine.compress('s3', 's4')
    expect(await m.svc.sessionProject('neo', 's4')).toBeNull()
    expect(await m.ids(null)).toEqual(['s4'])
  })

  it('counts with its waiting question, whichever id that has', async () => {
    const m = await make()
    m.engine.add('s1')
    m.engine.add('free')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    const ask = (sessionId: string): InboxItem => ({ key: `chat:${sessionId}`, kind: 'chat-approval', title: 't', who: 'neo', at: 1, sessionId })
    m.inbox.push(ask('s1'), ask('s2'), ask('free'))
    expect((await m.view()).waiting).toBe(2)
  })

  it('a move whose other ids cannot be read changes nothing', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.get.mockRejectedValue(new EngineHttpError(503, ''))
    await expect(m.link('s1', null)).rejects.toThrow('chat.engineStatus')
    expect(m.state('s1')).toBe(m.id)
  })

  it('two moves right after each other end with the second', async () => {
    const m = await make()
    m.engine.add('s1')
    const read = m.engine.get.getMockImplementation()!
    m.engine.get.mockImplementationOnce(async (p, q) => {
      await new Promise((r) => setTimeout(r, 10))
      return read(p, q)
    })
    await Promise.all([m.link('s1', m.id), m.link('s1', m.other)])
    expect(m.state('s1')).toBe(m.other)
  })

  it('is deleted with the links of all its ids', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    await m.svc.sessionProject('neo', 's2')
    await m.svc.sessionsDeleted('neo', await m.chat.deleteSession('s2', 'neo'))
    expect([m.state('s1'), m.state('s2')]).toEqual([undefined, undefined])
  })

  it('is still shown in its project while the links cannot be written', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    vi.spyOn(m.file, 'isHeldBack').mockReturnValue(true)
    expect(await m.ids(m.id)).toEqual(['s2'])
    expect(await m.svc.sessionProject('neo', 's2')).toBe(m.id)
  })
})

describe('a branch', () => {
  it('is in the project of the conversation it was made from, also of a compressed one', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    m.engine.branch('s2', 'b1')
    m.engine.branch('b1', 'c1')
    expect(await m.svc.sessionProject('neo', 'c1')).toBe(m.id)
    expect(await m.ids(m.id)).toEqual(['c1', 'b1', 's2'])
    expect((await m.view()).counts.sessions).toBe(3)
  })

  it('is moved and taken out alone, and stays when the first one goes', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.branch('s1', 'b1')
    m.engine.branch('s1', 'b2')
    await m.link('b1', null)
    expect(m.state('s1')).toBe(m.id)
    expect(await m.ids(m.id)).toEqual(['b2', 's1'])
    await m.link('s1', null)
    expect(await m.ids(m.id)).toEqual(['b2'])
  })

  it('that was compressed is one conversation', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.branch('s1', 'b1')
    m.engine.compress('b1', 'b2')
    expect(await m.ids(m.id)).toEqual(['b2', 's1'])
    expect((await m.view()).counts.sessions).toBe(2)
    await m.link('b2', null)
    expect(['s1', 'b1', 'b2'].map(m.state)).toEqual([m.id, null, null])
  })

  it('of a conversation without a project is looked at once', async () => {
    const m = await make(2)
    m.engine.add('p')
    await m.link('p', m.id)
    m.engine.add('s1')
    m.engine.branch('s1', 'b1')
    m.engine.branch('gone', 'b2')
    await m.view()
    m.engine.get.mockClear()
    expect(await m.ids(null)).toEqual(['b2', 'b1'])
    expect(m.engine.reads()).toBe(0)
  })
})

describe('sub-agents and /new', () => {
  it('are no conversations of the project, not even when the engine compressed the first one', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.subagent('s1', 'a1')
    m.engine.compress('a1', 'a2')
    m.engine.compress('s1', 's2')
    m.engine.add('r1', { parent_session_id: 's2', _reset_from: 's2' })
    for (const x of ['a1', 'a2', 'r1']) expect(await m.svc.sessionProject('neo', x), x).toBeNull()
    expect(['a1', 'a2', 'r1'].map(m.state)).toEqual([undefined, undefined, undefined])
    expect(await m.ids(m.id)).toEqual(['s2'])
  })
})

describe('a conversation after /new', () => {
  const telegram = JSON.stringify({ platform: 'telegram', chat_id: '42' })

  it('of a messaging bot is its own, and stays in its project when it is compressed, also when the list is read first', async () => {
    const m = await make()
    m.engine.add('s0', { origin_json: telegram })
    m.engine.reset('s0', 'r1')
    await m.link('s0', m.other)
    expect(await m.svc.sessionProject('neo', 'r1')).toBeNull()
    await m.link('r1', m.id)
    m.engine.compress('r1', 'r2')
    expect(await m.ids(m.id)).toEqual(['r2'])
    expect((await m.view()).counts.sessions).toBe(1)
    expect(await m.ids(null)).toEqual([])
    expect(await m.svc.sessionProject('neo', 'r2')).toBe(m.id)
    await m.link('r2', null)
    expect(['s0', 'r1', 'r2'].map(m.state)).toEqual([m.other, null, null])
  })

  it.each(['list', 'walk'])('of a local chat is the same conversation: %s first', async (first) => {
    const m = await make()
    m.engine.addLocal('s0')
    await m.link('s0', m.id)
    m.engine.compress('s0', 's1')
    m.engine.reset('s1', 'r1')
    const list = async () => expect(await m.ids(m.id)).toEqual(['r1'])
    const walk = async () => expect(await m.svc.sessionProject('neo', 'r1')).toBe(m.id)
    for (const step of first === 'list' ? [list, walk] : [walk, list]) await step()
    expect((await m.view()).counts.sessions).toBe(1)
    // Asked by an old id after a restart, when nothing is remembered.
    const { svc } = m.start()
    await svc.link({ kind: 'session', key: 'neo/s0' }, null)
    expect(['s0', 's1', 'r1'].map(m.state)).toEqual([null, null, null])
  })

  it('of a local branch is still in the project of the first conversation', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.addLocal('b1', { parent_session_id: 's1', _branched_from: 's1' })
    m.engine.reset('b1', 'r1')
    expect(await m.ids(m.id)).toEqual(['r1', 's1'])
  })
})

describe('rows without a mark', () => {
  it('a branch from before the engine marked them is in the project; one that is nobody\'s is looked at once', async () => {
    const m = await make()
    m.engine.add('s1', { end_reason: 'branched' })
    await m.link('s1', m.id)
    m.engine.add('b1', { parent_session_id: 's1' })
    expect(await m.ids(m.id)).toEqual(['b1', 's1'])
    m.engine.add('x1')
    m.engine.add('x2', { parent_session_id: 'x1', source: 'gui' })
    const page = m.engine.get.getMockImplementation()!
    // Its parent was ended in another way since: the list has the row, and nothing says what it is.
    m.engine.get.mockImplementation(async (p, q) => {
      const r = await page(p, q)
      return p === '/api/sessions' ? { sessions: [...r.sessions, m.engine.find('x2')] } : r
    })
    expect(await m.ids(null)).toContain('x2')
    m.engine.get.mockClear()
    await m.view()
    expect(m.engine.reads()).toBe(0)
  })
})

describe('while a conversation is being moved', () => {
  it('a compression does not bring the old project back', async () => {
    const m = await make()
    m.engine.add('s1')
    await m.link('s1', m.id)
    m.engine.compress('s1', 's2')
    const read = m.engine.get.getMockImplementation()!
    let done = false
    m.engine.get.mockImplementation(async (p, q) => {
      const r = await read(p, q)
      if (p === '/api/sessions/s1' && !done) {
        done = true
        m.engine.compress('s2', 's3')
        await m.svc.sessionProject('neo', 's3')
      }
      return r
    })
    await m.link('s2', null)
    expect(done).toBe(true)
    expect(['s1', 's2', 's3'].map(m.state)).toEqual([null, null, null])
  })

  it('its deletion wins, and a move that comes later does nothing', async () => {
    const m = await make()
    m.engine.add('s1')
    const move = m.link('s1', m.id)
    const deleted = m.svc.sessionsDeleted('neo', await m.chat.deleteSession('s1', 'neo'))
    await Promise.all([move, deleted])
    expect(m.state('s1')).toBeUndefined()
    await m.link('s1', m.id)
    expect(m.state('s1')).toBeUndefined()
  })
})

describe('what is made in a project', () => {
  it('is linked; an unknown or archived project and a switched-off feature give none, without an error', async () => {
    const m = await make()
    m.svc.made({ kind: 'session', key: 'neo/n1' }, m.id)
    m.svc.made({ kind: 'job', key: 'neo/j1' }, m.id)
    expect(m.store.links(m.id)).toHaveLength(2)
    await m.svc.update(m.other, { archived: true })
    for (const p of [m.other, 'p_missing', '', undefined, 5]) m.svc.made({ kind: 'session', key: 'neo/n2' }, p)
    m.svc.made({ kind: 'session', key: 'share-0123456789abcdef/n2' }, m.id)
    await m.svc.setEnabled(false)
    m.svc.made({ kind: 'session', key: 'neo/n2' }, m.id)
    expect(m.state('n2')).toBeUndefined()
    expect(m.store.links(m.id)).toHaveLength(2)
  })

  it('a conversation that the engine made again is one with its first id', async () => {
    const m = await make()
    m.svc.made({ kind: 'session', key: 'neo/n1' }, m.id)
    m.svc.sessionRenewed('neo', 'n1', 'n2')
    expect([m.state('n1'), m.state('n2')]).toEqual([m.id, m.id])
    m.engine.add('n2')
    expect(await m.ids(m.id)).toEqual(['n2'])
    await m.link('n1', null)
    expect([m.state('n1'), m.state('n2')]).toEqual([null, null])
  })
})
