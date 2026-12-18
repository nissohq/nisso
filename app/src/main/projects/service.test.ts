// @vitest-environment node
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionListItem } from '../../shared/chat'
import type { InboxItem } from '../../shared/inbox'
import { BOT_NAME } from '../../shared/bots'
import type { FolderState } from '../../shared/projects'
import { createFsService } from '../files/fs-service'
import { freezeStateFiles, StateFile } from '../state-file'
import { EngineHttpError } from '../engine-api/http'
import { EVENTS_FILE, INDEX_FILE } from './index-file'
import { ProjectsService, type ProjectsDeps } from './service'
import { ProjectStore } from './store'

let tmp: string
let docs: string
let engineHome: string
beforeEach(() => {
  tmp = mkdtempSync(join(os.tmpdir(), 'projects-svc-'))
  docs = join(tmp, 'docs')
  mkdirSync(docs)
  engineHome = join(tmp, 'engine')
  mkdirSync(engineHome)
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const session = (id: string, profile = 'neo', lastActive = 10) => ({ id, title: id, preview: null, lastActive, source: 'gui', profile })
const card = (id: string, status = 'todo') => ({ id, title: id, assignee: null, status, comment_count: 0, latest_summary: null })
const job = (id: string, profile = 'neo', last_run_at: number | string | null = null) => ({ id, profile, name: id, last_run_at })
const app = (slug: string) => ({ slug, title: slug, profile: 'neo', createdAt: 1, updatedAt: 5, currentVersion: 1, versions: [] })

function make(o: { kanban?: () => boolean; apps?: boolean; root?: string | null; get?: (path: string, q?: { profile?: string }) => Promise<unknown> } = {}) {
  const boards: Record<string, ReturnType<typeof card>[]> = { main: [card('m1'), card('m2')] }
  const sessions: Record<string, ReturnType<typeof session>[]> = { neo: [session('s1'), session('s2', 'neo', 20)], default: [session('d1', 'default')] }
  const inbox: InboxItem[] = []
  const home = {
    profiles: vi.fn(async () => Object.keys(sessions).map((name) => ({ name, displayName: name }))),
    boards: vi.fn(async () => Object.entries(boards).map(([slug, ts]) => ({ slug, name: slug, total: ts.length }))),
    boardSlugs: vi.fn(async () => [...Object.keys(boards), 'stored']),
    board: vi.fn(async (slug: string) => ({ columns: [{ name: 'todo', tasks: boards[slug] }] })),
    createBoard: vi.fn(async (slug: string, _name: string) => {
      boards[slug] ??= []
      return slug
    }),
    createTask: vi.fn(async (_board: string, _input: object) => ({ id: 't_1' }))
  }
  const cron = { cronJobs: vi.fn(async () => [job('j1', 'neo', 30), job('j2')]) }
  const chat = {
    sessionsPage: vi.fn(async (q: { profile?: string; offset?: number }) => ({ sessions: sessions[q.profile!].slice(q.offset ?? 0, (q.offset ?? 0) + 2), state: 'ready' as 'ready' | 'starting' })),
    sessionById: vi.fn(async (id: string, profile: string, _o?: { archived?: boolean }): Promise<ReturnType<typeof session> | null> => sessions[profile].find((s) => s.id === id) ?? null)
  }
  const published = { views: vi.fn(async () => [app('shop'), app('menu')].map((a) => ({ ...a, url: 'http://127.0.0.1:1/', thumbnail: null, installed: false }))), store: { list: vi.fn(() => [app('shop'), app('menu')]) } }
  const fsv = createFsService(tmp)
  const list = vi.fn((dir: string) => fsv.listDir(dir, false))
  const store = new ProjectStore(new StateFile(join(tmp, 'data', 'nisso-projects.json')))
  const svc = new ProjectsService({
    store,
    home,
    cron,
    chat,
    http: { get: o.get ?? (async () => Promise.reject(new EngineHttpError(404, ''))) },
    inbox: { items: () => inbox },
    apps: () => (o.apps === false ? null : published),
    docs: { root: () => (o.root === undefined ? docs : o.root), list, names: list, home: tmp },
    engineHome: () => engineHome,
    kanban: o.kanban
  } as unknown as ProjectsDeps)
  return { svc, store, home, cron, chat, published, list, boards, sessions, inbox }
}

const names = async (svc: ProjectsService, id: string | null) => {
  const r = await svc.items(id)
  return { sessions: r.sessions.map((s) => s.id), docs: r.docs.map((d) => d.name), tasks: r.tasks.map((t) => `${t.board}/${t.id}`), jobs: r.jobs.map((j) => j.id), apps: r.apps.map((a) => a.slug), failed: r.failed }
}

describe('ProjectsService folder and board', () => {
  it('makes neither before it is needed, and the board once', async () => {
    const { svc, home } = make()
    const made = vi.fn()
    svc.on('board', made)
    const { id } = await svc.create({ name: 'Webshop' })
    expect(home.createBoard).not.toHaveBeenCalled()
    expect(existsSync(join(docs, 'webshop'))).toBe(false)
    expect(await Promise.all([svc.ensureBoard(id), svc.ensureBoard(id)])).toEqual(['webshop', 'webshop'])
    expect(await svc.ensureBoard(id)).toBe('webshop')
    expect(home.createBoard).toHaveBeenCalledTimes(1)
    expect(home.createBoard).toHaveBeenCalledWith('webshop', 'Webshop')
    expect(made).toHaveBeenCalledTimes(1)
    expect(await svc.ensureFolder(id)).toBe(join(docs, 'webshop'))
    expect(existsSync(join(docs, 'webshop'))).toBe(true)
  })

  it('with the kanban on every active project gets its board by itself, and one that failed gets it later', async () => {
    let on = false
    const { svc, home, store } = make({ kanban: () => on })
    const a = await svc.create({ name: 'Webshop' })
    const old = await svc.create({ name: 'Old' })
    await svc.update(old.id, { archived: true })
    await svc.syncEngine()
    expect(home.createBoard).not.toHaveBeenCalled()
    on = true
    home.createBoard.mockRejectedValueOnce(new Error('down'))
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await svc.syncEngine()
    await vi.waitFor(() => expect(said).toHaveBeenCalled())
    said.mockRestore()
    expect(store.get(a.id)?.board).toBeFalsy()
    await svc.syncEngine()
    await vi.waitFor(() => expect(store.get(a.id)?.board).toBe('webshop'))
    const b = await svc.create({ name: 'Office' })
    await vi.waitFor(() => expect(store.get(b.id)?.board).toBe('office'))
    expect(store.get(old.id)?.board).toBeFalsy()
    home.boardSlugs.mockClear()
    await svc.syncEngine()
    await new Promise((r) => setTimeout(r, 20))
    expect(home.boardSlugs).not.toHaveBeenCalled()
  })

  it('never takes a board that is already there for a new one', async () => {
    const { svc, boards } = make()
    boards.webshop = [card('old')]
    const { id } = await svc.create({ name: 'Webshop' })
    expect(await svc.ensureBoard(id)).toBe('webshop-2')
  })

  it('two projects that need a board at the same time get two', async () => {
    const { svc, boards, home } = make()
    boards.webshop = [card('old')]
    const a = await svc.create({ name: 'Webshop' })
    const b = await svc.create({ name: 'Webshop' })
    const got = await Promise.all([svc.ensureBoard(a.id), svc.ensureBoard(b.id)])
    expect(new Set(got).size).toBe(2)
    expect(home.createBoard).not.toHaveBeenCalledWith('webshop', expect.anything())
  })

  it('a board the owner gave to another project meanwhile is not taken', async () => {
    const { svc, home, boards } = make()
    const a = await svc.create({ name: 'Webshop' })
    const b = await svc.create({ name: 'Other' })
    home.createBoard.mockImplementationOnce(async (slug) => {
      boards[slug] = []
      await svc.update(b.id, { board: slug })
      return slug
    })
    expect(await svc.ensureBoard(a.id)).toBe('webshop-2')
    expect((await svc.state()).projects.map((p) => p.board)).toEqual(['webshop-2', 'webshop'])
  })

  it('never writes its name over a board of the owner, not even over one that is put away', async () => {
    const { svc, home } = make()
    const { id } = await svc.create({ name: 'Stored' })
    expect(await svc.ensureBoard(id)).toBe('stored-2')
    expect(home.createBoard).toHaveBeenCalledTimes(1)
  })

  it('a board that was made on the other machine is made here with the very same slug', async () => {
    const { svc, home, boards } = make()
    const { id } = await svc.create({ name: 'Webshop', board: 'shop-7' })
    expect(await Promise.all([svc.ensureBoard(id), svc.ensureBoard(id)])).toEqual(['shop-7', 'shop-7'])
    expect(home.createBoard.mock.calls).toEqual([['shop-7', 'Webshop']])
    // One that is here, or put away here, keeps its name.
    boards.mine = [card('old')]
    for (const board of ['mine', 'stored']) expect(await svc.ensureBoard((await svc.create({ name: 'X', board })).id)).toBe(board)
    expect(home.createBoard).toHaveBeenCalledTimes(1)
  })

  it('a failed board creation can be tried again', async () => {
    const { svc, home } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    home.createBoard.mockRejectedValueOnce(new Error('down'))
    await expect(svc.ensureBoard(id)).rejects.toThrow('down')
    expect(await svc.ensureBoard(id)).toBe('webshop')
  })

  it('a board belongs to one project', async () => {
    const { svc } = make()
    const a = await svc.create({ name: 'A', board: 'webshop' })
    const b = await svc.create({ name: 'B' })
    await expect(svc.create({ name: 'C', board: 'webshop' })).rejects.toThrow('projects.boardTaken')
    await expect(svc.update(b.id, { board: 'webshop' })).rejects.toThrow('projects.boardTaken')
    await expect(svc.update(b.id, { board: 'No Slug' })).rejects.toThrow('projects.boardInvalid')
    await svc.update(a.id, { board: null })
    expect((await svc.update(b.id, { board: 'webshop' })).board).toBe('webshop')
  })

  it('refuses a folder outside the documents, also through a symlink', async () => {
    const { svc } = make()
    mkdirSync(join(tmp, 'elsewhere'))
    symlinkSync(join(tmp, 'elsewhere'), join(docs, 'out'))
    for (const folder of ['../x', '/etc', '.', 'a/../../x', 'out', 'out/deep', 'out\\deep']) await expect(svc.create({ name: 'D', folder }), folder).rejects.toThrow('projects.folderInvalid')
    const p = await svc.create({ name: 'D' })
    await expect(svc.update(p.id, { folder: 'out' })).rejects.toThrow('projects.folderInvalid')
    // A link put there later is not followed either.
    symlinkSync(join(tmp, 'elsewhere'), join(docs, 'd'))
    await expect(svc.ensureFolder(p.id)).rejects.toThrow('projects.folderInvalid')
    expect((await svc.items(p.id)).failed).toEqual(['docs'])
  })

  it('a folder belongs to one project', async () => {
    const { svc } = make()
    const a = await svc.create({ name: 'A', folder: 'Clients/shop' })
    for (const folder of ['clients/shop', 'Clients', 'Clients/shop/sub', 'Clients\\shop']) await expect(svc.create({ name: 'B', folder }), folder).rejects.toThrow('projects.folderTaken')
    expect((await svc.update(a.id, { folder: 'Clients/shop/new' })).folder).toBe('Clients/shop/new')
    // A default folder steps aside instead.
    expect((await svc.create({ name: 'Clients' })).folder).toBe('clients-2')
  })

  it('has no folder without a documents root', async () => {
    const { svc } = make({ root: null })
    const { id } = await svc.create({ name: 'A' })
    expect(await svc.ensureFolder(id)).toBeNull()
    expect((await svc.items(id)).failed).toEqual([])
  })
})

describe('ProjectsService items', () => {
  async function filled(o: Parameters<typeof make>[0] = {}) {
    const m = make(o)
    const { id } = await m.svc.create({ name: 'Shop', board: 'shop' })
    m.boards.shop = [card('t1'), card('t2'), card('t3')]
    await m.svc.link({ kind: 'session', key: 'neo/s1' }, id)
    await m.svc.link({ kind: 'job', key: 'neo/j1' }, id)
    await m.svc.link({ kind: 'app', key: 'shop' }, id)
    await m.svc.link({ kind: 'task', key: 'main/m1' }, id)
    mkdirSync(join(docs, 'shop'))
    writeFileSync(join(docs, 'shop', 'a.md'), '# A')
    writeFileSync(join(docs, 'loose.md'), '# B')
    return { ...m, id }
  }

  it('lists what belongs to the project, and what belongs to none', async () => {
    const { svc, id } = await filled()
    expect(await names(svc, id)).toEqual({ sessions: ['s1'], docs: ['a.md'], tasks: ['main/m1', 'shop/t1', 'shop/t2', 'shop/t3'], jobs: ['j1'], apps: ['shop'], failed: [] })
    expect(await names(svc, null)).toEqual({ sessions: ['s2', 'd1'], docs: ['loose.md'], tasks: ['main/m2'], jobs: ['j2'], apps: ['menu'], failed: [] })
    await expect(svc.items('p_missing')).rejects.toThrow('projects.notFound')
  })

  it('a linked task wins over its board, and one taken out is in no project', async () => {
    const { svc, id } = await filled()
    const other = (await svc.create({ name: 'Other' })).id
    await svc.link({ kind: 'task', key: 'shop/t1' }, other)
    await svc.link({ kind: 'task', key: 'shop/t2' }, null)
    expect(svc.projectOfTask('shop', 't1')).toBe(other)
    expect(svc.projectOfTask('shop', 't2')).toBeNull()
    expect(svc.projectOfTask('shop', 't3')).toBe(id)
    expect((await names(svc, other)).tasks).toEqual(['shop/t1'])
    expect((await names(svc, null)).tasks).toEqual(['main/m2', 'shop/t2'])
    const counts = Object.fromEntries((await svc.state()).projects.map((p) => [p.id, p.counts.tasks]))
    expect(counts).toEqual({ [id]: 2, [other]: 1 })
  })

  it('one broken source does not empty the page', async () => {
    const { svc, id, cron, home, chat } = await filled()
    cron.cronJobs.mockRejectedValue(new Error('x'))
    const r = await svc.items(id)
    expect(r.failed).toEqual(['jobs'])
    expect(r.sessions).toHaveLength(1)
    home.board.mockImplementation(async (slug) => {
      if (slug === 'main') throw new Error('x')
      return { columns: [{ name: 'todo', tasks: [card('t1')] }] }
    })
    chat.sessionsPage.mockResolvedValue({ sessions: [], state: 'starting' })
    const r2 = await svc.items(id)
    expect([...r2.failed].sort()).toEqual(['jobs', 'sessions', 'tasks'])
    expect(r2.tasks.map((t) => t.id)).toEqual(['t1'])
  })

  it('reads an old linked conversation by its id, however old, and drops one that is gone', async () => {
    const { svc, id, sessions, chat } = await filled()
    for (let i = 0; i < 40; i++) sessions.neo.push(session(`x${i}`))
    sessions.neo.push(session('old', 'neo', 1))
    for (const key of ['neo/old', 'neo/gone']) await svc.link({ kind: 'session', key }, id)
    expect(await names(svc, id)).toMatchObject({ sessions: ['s1', 'old'], failed: [] })
    expect(chat.sessionsPage).toHaveBeenCalledTimes(1)
    expect((await svc.state()).projects[0].counts.sessions).toBe(2)
  })

  it('the counts do not read the same old conversations again and again', async () => {
    const { svc, id, chat } = await filled()
    for (let i = 0; i < 12; i++) await svc.link({ kind: 'session', key: `neo/gone${i}` }, id)
    let now = 0
    let most = 0
    chat.sessionById.mockImplementation(async () => {
      most = Math.max(most, ++now)
      await new Promise((r) => setTimeout(r, 1))
      now--
      return null
    })
    await svc.state()
    await svc.state()
    expect(chat.sessionById).toHaveBeenCalledTimes(12)
    expect(most).toBeLessThanOrEqual(4)
  })

  it('the counts read an old conversation once over polls a minute apart, the page of the project reads it fresh', async () => {
    const { svc, id, sessions, chat } = await filled()
    for (let i = 0; i < 40; i++) sessions.neo.push(session(`x${i}`))
    sessions.neo.push(session('old', 'neo', 1))
    await svc.link({ kind: 'session', key: 'neo/old' }, id)
    const reads = () => chat.sessionById.mock.calls.filter(([sid]) => sid === 'old').length
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      for (const minute of [0, 1, 2]) {
        clock.mockReturnValue(start + minute * 61_000)
        expect((await svc.state()).projects[0].counts.sessions).toBe(2)
      }
      expect(reads()).toBe(1)
      await svc.items(id)
      expect(reads()).toBe(2)
      clock.mockReturnValue(start + 13 * 60_000)
      await svc.state()
      expect(reads()).toBe(3)
    } finally {
      clock.mockRestore()
    }
  })

  it('a linked conversation that its bot surely does not have any more loses its link; any other failure keeps it', async () => {
    const notFound = new EngineHttpError(404, JSON.stringify({ error: { message: 'Session not found: gone', type: 'invalid_request_error', code: 'session_not_found' } }))
    const answers: Record<string, unknown> = { 'neo/gone': notFound, 'neo/deleted': new EngineHttpError(404, '{"detail":"Session not found"}'), 'neo/noprofile': new EngineHttpError(404, '{"detail":"Profile not found"}'), 'neo/archived': { id: 'archived', archived: true }, 'neo/rejected': new EngineHttpError(404, 'Not Found'), 'neo/broken': new EngineHttpError(500, '') }
    const get = async (path: string, q?: { profile?: string }) => {
      const answer = answers[`${q?.profile}/${decodeURIComponent(path.split('/').pop()!)}`] ?? new EngineHttpError(404, '')
      if (answer instanceof Error) throw answer
      return answer
    }
    const { svc, store, id } = await filled({ get })
    for (const key of Object.keys(answers)) store.link({ kind: 'session', key }, id)
    await svc.state()
    expect(store.links(id).filter((r) => r.kind === 'session').map((r) => r.key).sort()).toEqual(['neo/archived', 'neo/broken', 'neo/noprofile', 'neo/rejected', 'neo/s1'])
  })

  it('remembers no more old conversations than it needs', async () => {
    const { svc, store, id, chat } = await filled()
    const keys = Array.from({ length: 600 }, (_x, i) => `neo/old${i}`)
    store.linkAll(keys.map((key) => ({ ref: { kind: 'session', key }, projectId: id })))
    await svc.state()
    const first = chat.sessionById.mock.calls.length
    await svc.state()
    // The first ones were put out of memory to make room for the last ones.
    expect(chat.sessionById.mock.calls.length).toBeGreaterThan(first)
  })

  it('a conversation that cannot be read keeps the others and marks the source', async () => {
    const { svc, id, chat, sessions } = await filled()
    sessions.neo.push(session('old1'), session('old2'))
    for (const key of ['neo/old1', 'neo/old2']) await svc.link({ kind: 'session', key }, id)
    chat.sessionById.mockImplementation(async (sid) => {
      if (sid === 'old1') throw new Error('busy')
      return session(sid)
    })
    const r = await names(svc, id)
    expect([[...r.sessions].sort(), r.failed]).toEqual([['old2', 's1'], ['sessions']])
    expect((await svc.state()).projects[0].counts.sessions).toBe(3)
  })

  it('finds a linked conversation on a later page', async () => {
    const { svc, id, sessions } = await filled()
    sessions.neo.push(session('s3'), session('s4'), session('old', 'neo', 1))
    await svc.link({ kind: 'session', key: 'neo/old' }, id)
    expect((await names(svc, id)).sessions).toEqual(['s1', 'old'])
  })

  it('a board that was deleted is not a failure', async () => {
    const { svc, id, boards } = await filled()
    delete boards.shop
    expect(await names(svc, id)).toMatchObject({ tasks: ['main/m1'], failed: [] })
  })

  it('without an apps service the apps are empty, not failed', async () => {
    const { svc, id } = await filled({ apps: false })
    expect(await names(svc, id)).toMatchObject({ apps: [], failed: [] })
    expect((await svc.state()).projects[0].counts.apps).toBe(0)
  })

  it('counts, reading every source once however many projects there are', async () => {
    const { svc, id, home, cron, chat, published, inbox } = await filled()
    const b = (await svc.create({ name: 'B', board: 'main' })).id
    await svc.link({ kind: 'session', key: 'neo/s2' }, b)
    await svc.link({ kind: 'job', key: 'neo/j2' }, b)
    await svc.update(b, { archived: true })
    const item = (o: Partial<InboxItem>): InboxItem => ({ key: String(inbox.length), kind: 'blocked', title: 't', who: 'neo', at: 1, ...o })
    inbox.push(item({ board: 'shop', taskId: 't1' }))
    inbox.push(item({ board: 'main', taskId: 'm1' }))
    inbox.push(item({ kind: 'chat-approval', sessionId: 's1' }))
    inbox.push(item({ kind: 'failed', who: 'cron', jobId: 'j1', cronProfile: 'neo' }))
    inbox.push(item({ kind: 'ask', ask: { askId: 'a', question: '?', expectsAnswer: true, profile: 'neo', board: 'shop', taskId: 't2' } }))
    // Not waiting: finished, closed, another bot's conversation.
    inbox.push(item({ kind: 'done', board: 'shop', taskId: 't1' }))
    inbox.push(item({ board: 'shop', taskId: 't1', closed: { at: 1, reason: 'answered' } }))
    inbox.push(item({ kind: 'chat-approval', who: 'default', sessionId: 's1' }))
    const { projects } = await svc.state()
    expect(projects.find((p) => p.id === id)).toMatchObject({ counts: { sessions: 1, docs: 1, tasks: 4, jobs: 1, apps: 1 }, waiting: 5 })
    expect(projects.find((p) => p.id === b)).toMatchObject({ archived: true, counts: { sessions: 1, docs: 0, tasks: 1, jobs: 1, apps: 0 }, waiting: 0, lastActivity: 20_000 })
    for (const f of [home.boards, cron.cronJobs, chat.sessionsPage, published.store.list]) expect(f).toHaveBeenCalledTimes(1)
    expect(home.board).not.toHaveBeenCalled()
  })

  it('tells the lists where each thing belongs, what was taken out, and what could not be read', async () => {
    const { svc, id, chat } = await filled()
    await svc.link({ kind: 'session', key: 'neo/s2' }, id)
    await svc.link({ kind: 'session', key: 'neo/s2' }, null)
    const s = await svc.state()
    expect(s).toMatchObject({ sessions: { 'neo/s1': id }, tasks: { 'main/m1': id }, jobs: { 'neo/j1': id }, apps: { shop: id } })
    expect(s.sessions['neo/s2'] ?? null).toBeNull()
    expect(s).not.toHaveProperty('failed')
    chat.sessionsPage.mockResolvedValue({ sessions: [], state: 'starting' })
    expect((await svc.state()).failed).toEqual(['sessions'])
  })

  describe('the rows of a list', () => {
    const rowOf = (id: string, x: Pick<SessionListItem, 'origin'> = {}): SessionListItem => ({ ...session(id), ...x })
    const engine = (stored: Record<string, object>) => vi.fn(async (path?: string) => {
      const id = decodeURIComponent(String(path).split('/').pop()!)
      if (!stored[id]) throw new EngineHttpError(404, '')
      return { id, ...stored[id] }
    })

    it('say what was found out of where they come from, and it is read once', async () => {
      const get = engine({ plain: {}, tip: { parent_session_id: 'old' }, old: { end_reason: 'compression' }, kid: { parent_session_id: 'base', _branched_from: 'base' }, base: {} })
      const { svc, store } = make({ get: get as never })
      const { id } = await svc.create({ name: 'Webshop' })
      store.link({ kind: 'session', key: 'neo/old' }, id)
      const unknown = { origin: 'unknown' as const }
      const rows = ['plain', 'tip', 'kid', 'missing'].map((x) => rowOf(x, unknown))
      expect((await svc.placeRows(rows, false)).map((r) => r.origin)).toEqual([null, 'unknown', { id: 'base', branch: true }, 'unknown'])
      // The one of the project has a link of its own now.
      expect((await svc.state()).sessions['neo/tip']).toBe(id)
      get.mockClear()
      await svc.placeRows(rows.slice(0, 3), false)
      expect(get).not.toHaveBeenCalled()
    })

    it('a listed one that has no parent costs nothing', async () => {
      const get = engine({})
      const { svc } = make({ get: get as never })
      await svc.create({ name: 'Webshop' })
      expect((await svc.placeRows([rowOf('a'), rowOf('b')], true)).map((r) => r.origin ?? null)).toEqual([null, null])
      expect(get).not.toHaveBeenCalled()
    })

    it('a slow or broken engine holds the list up only so long, and is not asked for all of it', async () => {
      vi.useFakeTimers()
      try {
        const get = vi.fn(() => new Promise<unknown>(() => {}))
        const { svc } = make({ get })
        await svc.create({ name: 'Webshop' })
        const rows = Array.from({ length: 50 }, (_, i) => rowOf(`r${i}`, { origin: 'unknown' as const }))
        const got = svc.placeRows(rows, false)
        await vi.advanceTimersByTimeAsync(2_000)
        expect((await got).every((r) => r.origin === 'unknown')).toBe(true)
        expect(get.mock.calls.length).toBeLessThanOrEqual(4)
      } finally {
        vi.useRealTimers()
      }
    })

    it('are left as they are with the feature off', async () => {
      const get = engine({ plain: {} })
      const { svc } = make({ get: get as never })
      await svc.create({ name: 'Webshop' })
      await svc.setEnabled(false)
      const rows = [rowOf('plain', { origin: 'unknown' as const })]
      expect(await svc.placeRows(rows, false)).toBe(rows)
      expect(get).not.toHaveBeenCalled()
    })
  })

  it('says whether what was made is in its project', async () => {
    const { svc } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    expect([svc.made({ kind: 'job', key: 'neo/j7' }, id), svc.made({ kind: 'job', key: 'neo/j8' }, 'p_gone')]).toEqual([true, false])
  })

  it('takes every bot that the sync takes, by one rule', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    for (const bot of ['_ops', 'neo.v2']) {
      expect(BOT_NAME.test(bot)).toBe(true)
      expect(svc.made({ kind: 'job', key: `${bot}/j7` }, id)).toBe(true)
      await svc.link({ kind: 'job', key: `${bot}/j8` }, id)
    }
    expect(store.links(id).map((r) => r.key)).toEqual(['_ops/j7', '_ops/j8', 'neo.v2/j7', 'neo.v2/j8'])
    expect(svc.made({ kind: 'job', key: '.hidden/j9' }, id)).toBe(false)
  })

  it('the counts of a source that is down are the links', async () => {
    const { svc, home, cron, chat } = await filled()
    for (const f of [home.boards, cron.cronJobs, chat.sessionsPage]) f.mockRejectedValue(new Error('down'))
    expect((await svc.state()).projects[0].counts).toEqual({ sessions: 1, docs: 1, tasks: 1, jobs: 1, apps: 1 })
  })
})

describe('ProjectsService writes', () => {
  it('deleting a project keeps its folder and board', async () => {
    const { svc, home } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    await svc.ensureBoard(id)
    const file = join((await svc.ensureFolder(id))!, 'a.md')
    writeFileSync(file, 'x')
    await svc.link({ kind: 'session', key: 'neo/s1' }, id)
    await svc.remove(id)
    expect(existsSync(file)).toBe(true)
    expect((await names(svc, null)).sessions).toContain('s1')
    expect((await home.boards()).map((b) => b.slug)).toContain('webshop')
  })

  it('switched off it shows nothing and refuses every write but the switch', async () => {
    const { svc, store, home } = make()
    const { id } = await svc.create({ name: 'A', board: 'main' })
    await svc.setEnabled(false)
    const ref = { kind: 'session', key: 'neo/s1' } as const
    const writes = [() => svc.create({ name: 'C' }), () => svc.update(id, { name: 'C' }), () => svc.remove(id), async () => svc.link(ref, id), () => svc.ensureBoard(id), () => svc.ensureFolder(id)]
    for (const write of writes) await expect(write()).rejects.toThrow('projects.off')
    expect(await svc.state()).toEqual({ enabled: false, projects: [], proposals: [], sessions: {}, foldersImported: false, projectContext: false })
    expect(await names(svc, null)).toEqual({ sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] })
    expect(svc.projectOfTask('main', 'm1')).toBeNull()
    expect(home.boards).not.toHaveBeenCalled()
    await svc.setEnabled(true)
    expect(store.get(id)?.name).toBe('A')
    expect((await svc.state()).projects).toHaveLength(1)
  })

  it('links only real items, and not into an archived project', async () => {
    const { svc } = make()
    const { id } = await svc.create({ name: 'A' })
    const bad = [
      { kind: 'session', key: 's1' },
      { kind: 'session', key: 'neo/' },
      { kind: 'session', key: 'neo/a/b' },
      { kind: 'session', key: 'share-0123456789abcdef/s1' },
      { kind: 'task', key: 'Main Board/t' },
      { kind: 'app', key: '../x' },
      { kind: 'doc', key: 'neo/x' },
      { kind: 'job', key: 5 },
      {}
    ]
    for (const ref of bad) await expect(svc.link(ref as never, id), JSON.stringify(ref)).rejects.toThrow('projects.itemInvalid')
    await svc.update(id, { archived: true })
    await expect(svc.link({ kind: 'app', key: 'shop' }, id)).rejects.toThrow('projects.archived')
  })

  it('tells of changes', async () => {
    const { svc } = make()
    const changed = vi.fn()
    svc.on('changed', changed)
    await svc.create({ name: 'A' })
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('ProjectsService and the engine', () => {
  const index = () => JSON.parse(readFileSync(join(engineHome, INDEX_FILE), 'utf8'))
  const made = (e: object) => appendFileSync(join(engineHome, EVENTS_FILE), `\n${JSON.stringify(e)}\n`)

  it('the index follows every change of the store', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    expect(index().projects[id]).toMatchObject({ name: 'Webshop', folder: join(docs, 'webshop') })
    await svc.update(id, { description: 'Bread' })
    expect(index().projects[id].description).toBe('Bread')
    store.link({ kind: 'session', key: 'neo/s1' }, id)
    expect(index().sessions).toEqual({ 'neo/s1': id })
    await svc.setEnabled(false)
    expect(index()).toEqual({ v: 1, enabled: false })
    await svc.setEnabled(true)
    await svc.remove(id)
    expect(index()).toMatchObject({ projects: {}, sessions: {} })
  })

  it('an index that cannot be written stops no change', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { svc, store } = make()
    mkdirSync(join(engineHome, INDEX_FILE))
    const { id } = await svc.create({ name: 'Webshop' })
    expect(store.get(id)?.name).toBe('Webshop')
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('a job that a bot made in a conversation of a project is listed in that project', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    store.link({ kind: 'session', key: 'neo/s1' }, id)
    made({ profile: 'neo', job: 'j1', session: 's1' })
    expect((await names(svc, id)).jobs).toEqual(['j1'])
    // As the plugin saw it: the app cannot tell the project of a task's or a sub-agent's conversation.
    made({ profile: 'neo', job: 'j2', session: 'unknown', project: id })
    await svc.syncEngine()
    expect(store.projectOf({ kind: 'job', key: 'neo/j2' })).toBe(id)
  })

  it('a job the owner has put somewhere stays there, and an unknown project is no project', async () => {
    const { svc, store } = make()
    const a = await svc.create({ name: 'Webshop' })
    const b = await svc.create({ name: 'Garden' })
    await svc.link({ kind: 'job', key: 'neo/j1' }, b.id)
    made({ profile: 'neo', job: 'j1', session: 's1', project: a.id })
    made({ profile: 'neo', job: 'j2', session: 's1', project: 'p_gone' })
    await svc.syncEngine()
    expect(store.projectOf({ kind: 'job', key: 'neo/j1' })).toBe(b.id)
    expect(store.projectOf({ kind: 'job', key: 'neo/j2' })).toBeNull()
  })

  it('two readers at once both see the new job', async () => {
    const { svc } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    made({ profile: 'neo', job: 'j1', session: 's1', project: id })
    const both = await Promise.all([names(svc, id), names(svc, id)])
    expect(both.map((r) => r.jobs)).toEqual([['j1'], ['j1']])
  })

  it('a job waits while the engine does not answer, and the others do not wait for it', async () => {
    let up = false
    const get = vi.fn(async () => {
      if (!up) throw new Error('down')
      return { id: 's9', parent_session_id: 's1', _branched_from: 's1' }
    })
    const { svc, store } = make({ get })
    const { id } = await svc.create({ name: 'Webshop' })
    store.link({ kind: 'session', key: 'neo/s1' }, id)
    made({ profile: 'neo', job: 'j1', session: 's9' })
    made({ profile: 'neo', job: 'j2', session: 's8' })
    made({ profile: 'neo', job: 'j3', session: 's9', project: id })
    await svc.syncEngine()
    expect(store.linksOf('job').map((l) => l.key)).toEqual(['neo/j3'])
    expect(get).toHaveBeenCalledTimes(1) // one that does not answer is not asked for each note
    up = true
    await svc.syncEngine()
    expect(store.projectOf({ kind: 'job', key: 'neo/j1' })).toBe(id)
    expect(existsSync(join(engineHome, EVENTS_FILE))).toBe(false)
  })

  it('many notes are one change, written before the engine is asked', async () => {
    let seen = -1
    const { svc, store } = make({ get: async () => ((seen = store.linksOf('job').length), Promise.reject(new EngineHttpError(404, ''))) })
    const { id } = await svc.create({ name: 'Webshop' })
    const changed = vi.fn()
    svc.on('changed', changed)
    made({ profile: 'neo', job: 'x', session: 's9' })
    for (let i = 0; i < 50; i++) made({ profile: 'neo', job: `j${i}`, session: 's1', project: id })
    await svc.syncEngine()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(seen).toBe(50)
  })

  it('a link that cannot be saved now is made the next time', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    made({ profile: 'neo', job: 'j1', session: 's1', project: id })
    const thaw = freezeStateFiles([join(tmp, 'data', 'nisso-projects.json')])
    await svc.syncEngine()
    expect(store.linksOf('job')).toEqual([])
    thaw()
    await svc.syncEngine()
    expect(store.projectOf({ kind: 'job', key: 'neo/j1' })).toBe(id)
    error.mockRestore()
  })

  it('while projects are off the notes wait', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    await svc.setEnabled(false)
    made({ profile: 'neo', job: 'j1', session: 's1', project: id })
    await svc.syncEngine()
    await svc.setEnabled(true)
    await svc.syncEngine()
    expect(store.projectOf({ kind: 'job', key: 'neo/j1' })).toBe(id)
  })

  it('writes the index of an engine that was installed later', async () => {
    rmSync(engineHome, { recursive: true })
    const { svc } = make()
    await svc.create({ name: 'Webshop' })
    expect(existsSync(engineHome)).toBe(false)
    mkdirSync(engineHome)
    await svc.syncEngine()
    expect(index().enabled).toBe(true)
  })
})

describe('what an approved proposal left out', () => {
  const ref = (what: string) => ({ kind: what.slice(0, what.indexOf(':')) as 'session', key: what.slice(what.indexOf(':') + 1) })
  const accepted = async (left: string[], docsOf: string[] = []) => {
    const m = make()
    m.store.propose({ id: 'pp_1', profile: 'neo', session: null, name: 'Webshop', color: '#126fd4', description: '', items: left.map(ref), docs: docsOf, titles: { 'main/m1': 'Pay the rent' }, status: 'waiting', at: 1 })
    const p = await m.svc.create({ name: 'Webshop' }, 'neo', { proposal: 'pp_1', unmoved: [] })
    m.store.setMoved('pp_1', [], [...left, ...docsOf])
    return { ...m, id: p.id }
  }

  it('is told with its title, until it is in a project', async () => {
    writeFileSync(join(docs, 'plan.md'), 'x')
    const { svc, id, home, boards } = await accepted(['session:neo/s1', 'task:main/m1', 'job:neo/j1', 'app:shop'], ['plan.md'])
    expect(boards.main).toHaveLength(2)
    expect(home.boards).not.toHaveBeenCalled()
    expect((await svc.state()).left).toEqual([
      { kind: 'session', key: 'neo/s1', title: 's1' },
      { kind: 'task', key: 'main/m1', title: 'Pay the rent' },
      { kind: 'job', key: 'neo/j1', title: 'j1' },
      { kind: 'app', key: 'shop', title: 'shop' },
      { kind: 'doc', key: 'plan.md', title: 'plan.md' }
    ])
    await svc.link({ kind: 'session', key: 'neo/s1' }, id)
    await svc.link({ kind: 'task', key: 'main/m1' }, null) // The owner wants it in none.
    await svc.link({ kind: 'job', key: 'neo/j1' }, id)
    mkdirSync(join(docs, 'webshop'))
    renameSync(join(docs, 'plan.md'), join(docs, 'webshop', 'plan.md'))
    expect((await svc.state()).left).toEqual([{ kind: 'app', key: 'shop', title: 'shop' }])
  })

  it.each([
    ['session', 'neo/s1'],
    ['task', 'main/m1'],
    ['job', 'neo/j1'],
    ['app', 'shop'],
    ['doc', '.hidden.md']
  ] as const)('the owner can leave it out for good: %s', async (kind, key) => {
    writeFileSync(join(docs, '.hidden.md'), 'x')
    const { svc, store } = await accepted(['session:neo/s1', 'task:main/m1', 'job:neo/j1', 'app:shop'], ['.hidden.md'])
    const before = await names(svc, null)
    const changed = vi.fn()
    svc.on('changed', changed)
    await expect((async () => svc.leaveOut({ kind: 'folder' as never, key }))()).rejects.toThrow('projects.itemInvalid')
    expect((await svc.state()).left).toHaveLength(5)
    await svc.leaveOut({ kind, key })
    expect(changed).toHaveBeenCalledTimes(1)
    const rest = (await svc.state()).left!
    expect(rest).toHaveLength(4)
    expect(rest.some((l) => l.kind === kind)).toBe(false)
    // Nothing is remembered of the item itself, and nothing has happened to it.
    if (kind !== 'doc') expect(store.linkState({ kind, key })).toBeUndefined()
    expect(await names(svc, null)).toEqual(before)
    expect(existsSync(join(docs, '.hidden.md'))).toBe(true)
    // After a restart.
    expect((await make().svc.state()).left).toEqual(rest)
    // Twice is once.
    await svc.leaveOut({ kind, key })
    expect((await svc.state()).left).toEqual(rest)
  })

  it('a document with the name of an item is not that item', async () => {
    mkdirSync(join(docs, 'app:shop'))
    const { svc } = await accepted(['job:neo/j1'], ['app:shop'])
    await svc.leaveOut({ kind: 'app', key: 'shop' })
    expect((await svc.state()).left).toHaveLength(2)
  })

  it('while the projects are off nothing can be left out or moved', async () => {
    const { svc, id, store } = await accepted(['app:shop'])
    await svc.setEnabled(false)
    await expect((async () => svc.leaveOut({ kind: 'app', key: 'shop' }))()).rejects.toThrow('projects.off')
    expect(store.proposals()[0].left).toEqual(['app:shop'])
    await expect(svc.takeDoc(id, '')).rejects.toThrow('projects.off')
    await expect(svc.takeDoc('p_none', 'a.md')).rejects.toThrow('projects.off')
  })

  it('is not told of what is gone, nor when its project was deleted', async () => {
    const a = await accepted(['session:neo/gone', 'job:neo/gone', 'app:gone'], ['gone.md', '/elsewhere/x.md'])
    expect((await a.svc.state()).left).toBeUndefined()
    rmSync(join(tmp, 'data'), { recursive: true })
    const b = await accepted(['session:neo/s1'])
    await b.svc.create({ name: 'Other' })
    expect((await b.svc.state()).left).toHaveLength(1)
    await b.svc.remove(b.id)
    expect((await b.svc.state()).left).toBeUndefined()
  })

  it('stays told of when it cannot be read', async () => {
    const { svc, chat, cron } = await accepted(['session:neo/s1', 'job:neo/j1'])
    chat.sessionById.mockRejectedValue(new Error('down'))
    cron.cronJobs.mockRejectedValue(new Error('down'))
    expect((await svc.state()).left).toEqual([{ kind: 'session', key: 'neo/s1', title: null }, { kind: 'job', key: 'neo/j1', title: null }])
  })
})

describe('a task made in a project', () => {
  it('goes on its board, which is made then', async () => {
    const { svc, home } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    expect(await svc.createTask(id, { title: 'Pay', body: 'now', assignee: 'neo' })).toEqual({ board: 'webshop', id: 't_1' })
    expect(home.createTask).toHaveBeenCalledWith('webshop', { title: 'Pay', body: 'now', assignee: 'neo', status: 'ready' })
  })

  it('is refused without a title (no board is made for it), in an archived project, and while projects are off', async () => {
    const { svc, home } = make()
    const { id } = await svc.create({ name: 'Webshop' })
    await expect(svc.createTask(id, { title: ' ' })).rejects.toThrow('home.emptyTaskTitle')
    await svc.update(id, { archived: true })
    await expect(svc.createTask(id, { title: 'Pay' })).rejects.toThrow('projects.archived')
    await svc.setEnabled(false)
    await expect(svc.createTask(id, { title: 'Pay' })).rejects.toThrow('projects.off')
    expect([home.createBoard.mock.calls, home.createTask.mock.calls]).toEqual([[], []])
  })
})

describe('the old folders of conversations', () => {
  const at = (folder: string, profile = 'neo') => ({ folder, title: 'T', profile })
  const folders = (): FolderState => ({
    folders: [{ id: 'f1', name: 'Clients' }, { id: 'f2', name: 'Home' }],
    members: { s1: at('f1'), s2: at('f1'), d1: at('f2', 'default') }
  })
  const all = (store: ProjectStore) => Object.fromEntries(store.list().map((p) => [p.name, store.links(p.id).map((r) => r.key)]))
  const DONE = { Clients: ['neo/s1', 'neo/s2'], Home: ['default/d1'] }

  it('become projects once: not again by a second call, another window or after a restart', async () => {
    const { svc, store } = make()
    await Promise.all([svc.importFolders(folders()), svc.importFolders(folders())])
    expect(all(store)).toEqual(DONE)
    expect((await svc.state()).foldersImported).toBe(true)
    expect((await svc.state()).sessions).toEqual({ 'neo/s1': store.list()[0].id, 'neo/s2': store.list()[0].id, 'default/d1': store.list()[1].id })
    await svc.remove(store.list()[1].id)
    const again = make()
    await again.svc.importFolders(folders())
    expect(all(again.store)).toEqual({ Clients: DONE.Clients })
  })

  it('a folder with the name of an active project goes into that one, an archived one is left alone', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: ' clients ' })
    const old = await svc.create({ name: 'Home' })
    await svc.update(old.id, { archived: true })
    await svc.importFolders(folders())
    expect(store.links(id).map((r) => r.key)).toEqual(DONE.Clients)
    expect(store.links(old.id)).toEqual([])
    expect(all(store)).toEqual({ clients: DONE.Clients, Home: ['default/d1'] })
  })

  it('skips what cannot be in a project, or was put somewhere by the owner meanwhile', async () => {
    const { svc, store } = make()
    const { id } = await svc.create({ name: 'A' })
    await svc.link({ kind: 'session', key: 'neo/s1' }, id)
    await svc.link({ kind: 'session', key: 'default/d1' }, null)
    await svc.importFolders({ ...folders(), members: { ...folders().members, 'no good/id': at('f1'), g1: at('f1', 'share-0123456789abcdef') } })
    expect(all(store)).toEqual({ A: ['neo/s1'], Clients: ['neo/s2'], Home: [] })
  })

  it('a name that no project may have is shortened or replaced', async () => {
    const { svc, store } = make()
    await svc.importFolders({ folders: [{ id: 'f1', name: 'x'.repeat(59) + '\u{1F600}yz' }, { id: 'f2', name: '\u200b' }], members: { s1: at('f1'), s2: at('f2') } })
    expect(all(store)).toEqual({ ['x'.repeat(59)]: ['neo/s1'], 'Unnamed project': ['neo/s2'] })
  })

  it('needs no engine', async () => {
    const { svc, store } = make({ get: async () => Promise.reject(new Error('down')) })
    await svc.importFolders(folders())
    expect(all(store)).toEqual(DONE)
  })

  it('one that stopped half way goes on the next time, without a second project', async () => {
    const { svc, store } = make()
    const create = store.create.bind(store)
    const thaw: (() => void)[] = []
    vi.spyOn(store, 'create').mockImplementation((...a) => {
      const p = create(...a)
      thaw.push(freezeStateFiles([join(tmp, 'data', 'nisso-projects.json')]))
      return p
    })
    await expect(svc.importFolders(folders())).rejects.toThrow('projects.moving')
    expect((await svc.state()).foldersImported).toBe(false)
    thaw.forEach((f) => f())
    vi.mocked(store.create).mockRestore()
    await svc.importFolders(folders())
    expect(all(store)).toEqual(DONE)
  })

  // Two of one name, two with the same beginning, two without a visible name, and one that has the name with the number.
  const alike = (): FolderState => {
    const long = 'x'.repeat(60)
    const names = ['Home', 'HOME', 'Home 2', `${long} one`, `${long} two`, '\u200b', '']
    return { folders: names.map((name, i) => ({ id: `f${i}`, name })), members: Object.fromEntries(names.map((_n, i) => [`m${i}`, at(`f${i}`)])) }
  }
  const APART = {
    Home: ['neo/m0'],
    'HOME 3': ['neo/m1'],
    'Home 2': ['neo/m2'],
    ['x'.repeat(60)]: ['neo/m3'],
    [`${'x'.repeat(58)} 2`]: ['neo/m4'],
    'Unnamed project': ['neo/m5'],
    'Unnamed project 2': ['neo/m6']
  }

  const withMembers = (m: ReturnType<typeof make>) => {
    for (const id of Object.keys(alike().members)) m.sessions.neo.push(session(id))
    return m
  }

  it('folders that would get the same name stay apart', async () => {
    const { svc, store } = withMembers(make())
    await svc.importFolders(alike())
    expect(all(store)).toEqual(APART)
  })

  it.each([1, 2, 3, 4, 5, 6, 7])('folders of the same name are neither merged nor doubled after a stop at project %i, also when one was renamed meanwhile', async (stop) => {
    const { svc, store } = withMembers(make())
    const write = vi.spyOn(StateFile.prototype, 'write')
    const create = store.create.bind(store)
    let n = 0
    vi.spyOn(store, 'create').mockImplementation((...a) => {
      const p = create(...a)
      if (++n === stop) write.mockImplementation(() => {
        throw new Error('disk full')
      })
      return p
    })
    await expect(svc.importFolders(alike())).rejects.toThrow('disk full')
    write.mockRestore()
    expect(store.list()).toHaveLength(stop)
    // After a restart. Renamed after the first stop, its name is free for the second folder.
    const again = withMembers(make())
    await again.svc.update(again.store.list()[0].id, { name: 'Mine' })
    await again.svc.importFolders(alike())
    const { Home, 'HOME 3': second, ...rest } = APART
    expect(again.store.list()).toHaveLength(7)
    expect(all(again.store)).toEqual({ ...rest, Mine: Home, [stop === 1 ? 'HOME' : 'HOME 3']: second })
  })

  it('a project that the owner deleted between two tries does not come back', async () => {
    const { svc, store, chat } = make()
    chat.sessionById.mockRejectedValueOnce(new Error('down'))
    const s = { ...folders(), members: { ...folders().members, x1: at('f2', 'old-bot') } }
    await expect(svc.importFolders(s)).rejects.toThrow('down')
    await svc.remove(store.list()[0].id)
    await svc.importFolders(s)
    expect(all(store)).toEqual({ Home: DONE.Home })
  })

  it('a name that is cut in the middle of an emoji gives one project', async () => {
    const couple = '\u{1F468}\u200d\u{1F469}'
    const { svc, store } = make()
    const s = { folders: [{ id: 'f1', name: 'x'.repeat(57) + couple }, { id: 'f2', name: 'y'.repeat(54) + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}' }], members: { s1: at('f1'), s2: at('f2') } }
    const create = vi.spyOn(store, 'finishFolders').mockImplementationOnce(() => {
      throw new Error('stopped')
    })
    await expect(svc.importFolders(s)).rejects.toThrow('stopped')
    create.mockRestore()
    await svc.importFolders(s)
    expect(store.list()).toHaveLength(2)
    expect(all(store)).toEqual({ ['x'.repeat(57) + '\u{1F468}']: ['neo/s1'], ['y'.repeat(54) + '\u{1F3F4}']: ['neo/s2'] })
  })

  it('the conversations of a renamed bot are found at its new name', async () => {
    const { svc, store, chat } = make()
    await svc.importFolders({ ...folders(), members: { s1: at('f1', 'old-neo'), d1: at('f2', 'default') } })
    expect(all(store)).toEqual({ Clients: ['neo/s1'], Home: ['default/d1'] })
    expect((await svc.state()).foldersImported).toBe(true)
    // Each at the bot that has it, once.
    expect(chat.sessionById.mock.calls.map(([id, profile]) => `${profile}/${id}`).sort()).toEqual(['default/d1', 'neo/s1'])
  })

  it('those of a removed bot get no link, so its folder has no number and no failure for ever', async () => {
    const { svc, store } = make()
    await svc.importFolders({ ...folders(), members: { gone1: at('f1', 'old-bot'), s2: at('f1') } })
    expect(all(store)).toEqual({ Clients: ['neo/s2'], Home: [] })
    const { projects, foldersImported } = await svc.state()
    expect([projects[0].counts.sessions, foldersImported]).toEqual([1, true])
    expect((await svc.items(projects[0].id)).failed).toEqual([])
  })

  it('an archived conversation of a renamed bot keeps its folder', async () => {
    const { svc, store, chat, sessions } = make()
    const archived = new Set(['s1'])
    chat.sessionById.mockImplementation(async (id, profile, o) => (archived.has(id) && !o?.archived ? null : sessions[profile].find((x) => x.id === id) ?? null))
    await svc.importFolders({ ...folders(), members: { s1: at('f1', 'old-neo') } })
    expect(all(store)).toEqual({ Clients: ['neo/s1'], Home: [] })
  })

  it('one bot that cannot be read does not stop the search at the others', async () => {
    const { svc, store, chat, sessions } = make()
    sessions.broken = []
    sessions.zed = [session('z1', 'zed')]
    chat.sessionById.mockImplementation(async (id, profile) => {
      if (profile === 'broken') throw new Error('down')
      return sessions[profile].find((x) => x.id === id) ?? null
    })
    // Another bot has it: that is the answer, and nothing is left open.
    await svc.importFolders({ ...folders(), members: { z1: at('f1', 'old-zed') } })
    expect(all(store)).toEqual({ Clients: ['zed/z1'], Home: [] })
    expect(store.foldersImported()).toBe(true)
  })

  it('what no readable bot has is asked again when a bot could not be read', async () => {
    const { svc, store, chat, sessions } = make()
    const asked: string[] = []
    chat.sessionById.mockImplementation(async (id, profile) => {
      asked.push(profile)
      if (profile === 'neo') throw new Error('down')
      return sessions[profile].find((x) => x.id === id) ?? null
    })
    await expect(svc.importFolders({ ...folders(), members: { x1: at('f1', 'old-neo') } })).rejects.toThrow('down')
    expect(asked).toEqual(['neo', 'default'])
    expect(store.foldersImported()).toBe(false)
  })

  it('without the engine none is linked, and all when it is back', async () => {
    const { svc, store, chat, sessions } = make()
    const s = { ...folders(), members: { ...folders().members, s9: at('f2', 'old-neo') } }
    sessions.neo.push(session('s9'))
    chat.sessionById.mockRejectedValue(new Error('down'))
    await expect(svc.importFolders(s)).rejects.toThrow('down')
    expect(all(store)).toEqual({ Clients: [], Home: [] })
    expect((await svc.state()).foldersImported).toBe(false)
    // Meanwhile one is taken out, and one is deleted.
    chat.sessionById.mockImplementation(async (id, profile) => sessions[profile].find((x) => x.id === id) ?? null)
    await svc.link({ kind: 'session', key: 'neo/s1' }, null)
    sessions.neo = sessions.neo.filter((x) => x.id !== 's2')
    await svc.sessionsDeleted('neo', ['s2'])
    const again = make()
    again.sessions.neo = sessions.neo
    await again.svc.importFolders(s)
    expect(all(again.store)).toEqual({ Clients: [], Home: ['default/d1', 'neo/s9'] })
    expect((await again.svc.state()).foldersImported).toBe(true)
  })

  it('when not even the bots can be read, the import is not done', async () => {
    const { svc, store, home } = make()
    home.profiles.mockRejectedValueOnce(new Error('down'))
    await expect(svc.importFolders(folders())).rejects.toThrow('down')
    expect(all(store)).toEqual({ Clients: [], Home: [] })
    expect(store.foldersImported()).toBe(false)
    await svc.importFolders(folders())
    expect(all(store)).toEqual(DONE)
    expect(store.foldersImported()).toBe(true)
  })

  // 0.1.x stored a conversation dragged into a folder under the main bot, whoever had it.
  it('a wrongly stored bot is not believed: the bot that has the conversation is found, each read once', async () => {
    const { svc, store, chat } = make()
    await svc.importFolders({ ...folders(), members: { s1: at('f1', 'default'), d1: at('f2', 'default') } })
    expect(all(store)).toEqual({ Clients: ['neo/s1'], Home: ['default/d1'] })
    expect(store.foldersImported()).toBe(true)
    const reads = chat.sessionById.mock.calls.map(([id, profile]) => `${profile}/${id}`)
    expect(reads.sort()).toEqual(['default/d1', 'default/s1', 'neo/s1'])
  })

  it('with the engine down nothing is believed and the import is not done; when it is back, all is in the right place', async () => {
    const { svc, store, chat, sessions } = make()
    const s = { ...folders(), members: { s1: at('f1', 'default'), d1: at('f2', 'default') } }
    chat.sessionById.mockRejectedValue(new Error('down'))
    await expect(svc.importFolders(s)).rejects.toThrow('down')
    expect(all(store)).toEqual({ Clients: [], Home: [] })
    expect(store.foldersImported()).toBe(false)
    chat.sessionById.mockImplementation(async (id, profile) => sessions[profile].find((x) => x.id === id) ?? null)
    await svc.importFolders(s)
    expect(all(store)).toEqual({ Clients: ['neo/s1'], Home: ['default/d1'] })
    expect(store.foldersImported()).toBe(true)
  })

  it('wait while projects are off', async () => {
    const { svc, store } = make()
    await svc.setEnabled(false)
    await expect(svc.importFolders(folders())).rejects.toThrow('projects.off')
    await svc.setEnabled(true)
    expect(store.list()).toEqual([])
    await svc.importFolders(folders())
    expect(all(store)).toEqual(DONE)
  })
})

describe('what the screens need of the state', () => {
  it('the tasks and jobs with a link of their own', async () => {
    const { svc } = make()
    const { id } = await svc.create({ name: 'Webshop', board: 'main' })
    await svc.link({ kind: 'job', key: 'neo/j1' }, id)
    await svc.link({ kind: 'task', key: 'main/m1' }, null)
    expect(await svc.state()).toMatchObject({ tasks: { 'main/m1': null }, jobs: { 'neo/j1': id } })
  })

  it('a waiting proposal has the title that its conversation has now, with or without projects', async () => {
    const { svc, store, sessions, chat } = make()
    const p = { id: 'pp_1', profile: 'neo', session: 's1', name: 'Shop', color: '#126fd4', description: '', items: [{ kind: 'session' as const, key: 'neo/s1' }, { kind: 'task' as const, key: 'main/m1' }], docs: [], titles: { 'main/m1': 'Bake' }, status: 'waiting' as const, at: 1 }
    sessions.neo[0].title = 'About bread'
    store.propose(p)
    expect((await svc.state()).proposals[0].titles).toEqual({ 'main/m1': 'Bake', 'neo/s1': 'About bread' })
    await svc.create({ name: 'Another' })
    expect((await svc.state()).proposals[0].titles).toEqual({ 'main/m1': 'Bake', 'neo/s1': 'About bread' })
    expect(store.proposals()[0].titles).toEqual({ 'main/m1': 'Bake' })
    chat.sessionById.mockRejectedValue(new Error('down'))
    store.propose({ ...p, id: 'pp_2', name: 'Other', items: [{ kind: 'session', key: 'neo/s2' }], titles: {} })
    expect((await svc.state()).proposals.find((x) => x.id === 'pp_2')!.titles ?? {}).toEqual({})
  })
})

describe('what a bot reads of one item of a project', () => {
  async function filled() {
    const m = make()
    const { id } = await m.svc.create({ name: 'Shop', board: 'shop' })
    const other = (await m.svc.create({ name: 'Other' })).id
    m.boards.shop = [card('t1')]
    await m.svc.link({ kind: 'session', key: 'neo/s1' }, id)
    await m.svc.link({ kind: 'job', key: 'neo/j1' }, id)
    mkdirSync(join(docs, 'shop'))
    vi.clearAllMocks()
    return { ...m, id, other }
  }
  /** None of the other sources of the project page is read. */
  const readNothingElse = (m: Awaited<ReturnType<typeof filled>>, except: string) => {
    const sources = { profiles: m.home.profiles, boards: m.home.boards, board: m.home.board, cronJobs: m.cron.cronJobs, sessionsPage: m.chat.sessionsPage, views: m.published.views, docs: m.list }
    for (const [name, f] of Object.entries(sources)) if (name !== except) expect(f, name).not.toHaveBeenCalled()
  }

  it('a conversation: the project\'s own, under the id it has now; one of another project, of none, taken out or gone is not', async () => {
    const m = await filled()
    const items = vi.spyOn(m.svc, 'items')
    expect(await m.svc.projectSession(m.id, 'neo', 's1')).toMatchObject({ id: 's1', profile: 'neo' })
    expect(await m.svc.projectSession(m.id, 'neo', 's2')).toBeNull()
    expect(await m.svc.projectSession(m.id, 'default', 's1')).toBeNull()
    await m.svc.link({ kind: 'session', key: 'neo/gone' }, m.id)
    expect(await m.svc.projectSession(m.id, 'neo', 'gone')).toBeNull()
    await m.svc.link({ kind: 'session', key: 'neo/s1' }, m.other)
    expect(await m.svc.projectSession(m.id, 'neo', 's1')).toBeNull()
    expect(await m.svc.projectSession(m.other, 'neo', 's1')).toMatchObject({ id: 's1' })
    await m.svc.link({ kind: 'session', key: 'neo/s1' }, null)
    expect(await m.svc.projectSession(m.other, 'neo', 's1')).toBeNull()
    expect(items).not.toHaveBeenCalled()
    readNothingElse(m, 'none')
  })

  it('a conversation that cannot be read now fails, it is not "not in the project"', async () => {
    const m = await filled()
    m.chat.sessionById.mockRejectedValue(new Error('busy'))
    await expect(m.svc.projectSession(m.id, 'neo', 's1')).rejects.toThrow('busy')
  })

  it('a job: the project\'s own; one of another project, of none or taken out is not', async () => {
    const m = await filled()
    const items = vi.spyOn(m.svc, 'items')
    expect(await m.svc.projectJob(m.id, 'neo', 'j1')).toMatchObject({ id: 'j1', profile: 'neo' })
    expect(await m.svc.projectJob(m.id, 'neo', 'j2')).toBeNull()
    expect(await m.svc.projectJob(m.id, 'default', 'j1')).toBeNull()
    await m.svc.link({ kind: 'job', key: 'neo/j1' }, m.other)
    expect(await m.svc.projectJob(m.id, 'neo', 'j1')).toBeNull()
    await m.svc.link({ kind: 'job', key: 'neo/j1' }, null)
    expect(await m.svc.projectJob(m.other, 'neo', 'j1')).toBeNull()
    expect(items).not.toHaveBeenCalled()
    readNothingElse(m, 'cronJobs')
    m.cron.cronJobs.mockRejectedValue(new Error('down'))
    await m.svc.link({ kind: 'job', key: 'neo/j1' }, m.id)
    await expect(m.svc.projectJob(m.id, 'neo', 'j1')).rejects.toThrow('down')
  })

  it('a job that a bot made in the project is in it before the page was ever opened', async () => {
    const m = await filled()
    appendFileSync(join(engineHome, EVENTS_FILE), `\n${JSON.stringify({ profile: 'neo', job: 'j2', session: 's1' })}\n`)
    expect(await m.svc.projectJob(m.id, 'neo', 'j2')).toMatchObject({ id: 'j2' })
  })

  it('the conversations alone: those of items, without reading the other sources', async () => {
    const m = await filled()
    const items = vi.spyOn(m.svc, 'items')
    expect(await m.svc.projectSessions(m.id)).toEqual({ rows: [expect.objectContaining({ id: 's1' })], failed: false })
    expect(items).not.toHaveBeenCalled()
    readNothingElse(m, 'sessionsPage')
    m.chat.sessionsPage.mockResolvedValue({ sessions: [], state: 'starting' })
    expect((await m.svc.projectSessions(m.id)).failed).toBe(true)
  })
})
