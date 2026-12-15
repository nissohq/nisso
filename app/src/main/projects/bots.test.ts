// @vitest-environment node
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Project, ProjectItems } from '../../shared/projects'
import { EngineHttpError } from '../engine-api/http'
import { BotProjects, type BotProjectsDeps } from './bots'

const ROOT = '/docs'
const NAME_IT = 'Name the project (project): an id or name from list_projects.'
const NO_SUCH = 'There is no such project. Use an id or name from list_projects.'

const project = (id: string, name: string, o: Partial<Project> = {}): Project => ({
  id,
  slug: name.toLowerCase(),
  name,
  color: '#126fd4',
  description: `About ${name}`,
  folder: name.toLowerCase(),
  board: null,
  createdBy: null,
  createdAt: 1,
  updatedAt: 1,
  archived: false,
  ...o
})

const empty = (): ProjectItems => ({ sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] })

function make(
  o: {
    context?: boolean
    items?: (id: string) => Promise<ProjectItems>
    http?: (path: string, q?: Record<string, unknown>) => Promise<unknown>
    runs?: (jobId: string, limit: number, profile: string) => Promise<unknown[]>
    taskDetail?: (board: string, id: string) => Promise<unknown>
    /** Tasks linked one by one: they win over the project of their board. */
    taskLinks?: Record<string, string | null>
  } = {}
) {
  const all = [project('p_a', 'Web Shop', { board: 'shop' }), project('p_b', 'Garden'), project('p_old', 'Old', { archived: true })]
  const sessionLinks: Record<string, string> = { 'neo/s1': 'p_a' }
  // The one-item reads answer as `items` would; a source that could not be read fails them.
  const source = o.items ?? (async () => empty())
  const one = async <T>(id: string, kind: 'sessions' | 'jobs', find: (r: ProjectItems) => T | undefined): Promise<T | null> => {
    const r = await source(id)
    const hit = find(r)
    if (hit === undefined && r.failed.includes(kind)) throw new Error('busy')
    return hit ?? null
  }
  const projects = {
    enabled: () => true,
    projectContext: () => o.context ?? true,
    sessionProject: vi.fn(async (profile: string, id: string) => sessionLinks[`${profile}/${id}`] ?? null),
    folderPath: async (id: string) => join(ROOT, all.find((p) => p.id === id)!.folder),
    docPath: async (path: string) => (path.startsWith(`${ROOT}/`) ? path.slice(ROOT.length + 1) : path),
    items: vi.fn(source),
    projectSessions: vi.fn(async (id: string) => {
      const r = await source(id)
      return { rows: r.sessions, failed: r.failed.includes('sessions') }
    }),
    projectSession: vi.fn((id: string, bot: string, sid: string) => one(id, 'sessions', (r) => r.sessions.find((c) => c.profile === bot && [c.id, ...(c.lineage ?? [])].includes(sid)))),
    projectJob: vi.fn((id: string, bot: string, jid: string) => one(id, 'jobs', (r) => r.jobs.find((j) => j.id === jid && (j.profile || 'default') === bot))),
    projectOfTask: vi.fn((board: string, id: string) => {
      const key = `${board}/${id}`
      return o.taskLinks && key in o.taskLinks ? o.taskLinks[key] : (all.find((p) => p.board === board)?.id ?? null)
    }),
    link: vi.fn(),
    made: vi.fn()
  }
  const deps = {
    store: {
      list: () => all.filter((p) => !p.archived),
      get: (id: string) => all.find((p) => p.id === id) ?? null,
      linkState: () => undefined
    },
    projects,
    proposals: { propose: vi.fn() },
    home: { boards: vi.fn(), board: vi.fn() },
    chat: { sessionById: vi.fn() },
    cron: { cronJobs: vi.fn() },
    http: { get: vi.fn(o.http ?? (async () => Promise.reject(new EngineHttpError(404, '')))) },
    apps: () => null,
    runs: vi.fn(o.runs ?? (async () => [])),
    taskDetail: vi.fn(o.taskDetail ?? (async () => Promise.reject(new Error('no task'))))
  } as unknown as BotProjectsDeps
  return {
    bots: new BotProjects(deps),
    projects,
    http: deps.http.get as ReturnType<typeof vi.fn>,
    runs: deps.runs as ReturnType<typeof vi.fn>,
    taskDetail: deps.taskDetail as ReturnType<typeof vi.fn>
  }
}

const err = (p: Promise<unknown>) => p.then(() => 'no error', (e: Error) => e.message)

describe('BotProjects.target', () => {
  it('finds a project by its id, or by its name in any case', async () => {
    const { bots } = make()
    expect((await bots.target('neo', null, null, 'p_b')).id).toBe('p_b')
    expect((await bots.target('neo', null, null, '  web shop ')).id).toBe('p_a')
    expect((await bots.target('neo', null, null, 'GARDEN')).id).toBe('p_b')
  })

  it('without one, the project of this conversation, when the engine tells it', async () => {
    const { bots } = make()
    expect((await bots.target('neo', 's1', null)).id).toBe('p_a')
    expect((await bots.target('neo', 'run', 'p_b', '')).id).toBe('p_b')
    expect(await err(bots.target('neo', 's2', null))).toBe(NAME_IT)
  })

  it('without one and without the engine telling it, asks for it and guesses nothing', async () => {
    const { bots, projects } = make({ context: false })
    expect(await err(bots.target('neo', 's1', 'p_a'))).toBe(NAME_IT)
    expect(await err(bots.target('neo', 's1', 'p_a', ' '))).toBe(NAME_IT)
    expect(projects.sessionProject).not.toHaveBeenCalled()
  })

  it('refuses an archived or unknown project', async () => {
    const { bots } = make()
    for (const p of ['p_old', 'Old', 'p_x', 'Nothing']) expect(await err(bots.target('neo', null, null, p)), p).toBe(NO_SUCH)
  })
})

describe('BotProjects.overview', () => {
  const session = (n: number, profile = 'neo') => ({ id: `s${n}`, title: `T${n}`, preview: null, lastActive: 1_700_000_000 + n, source: 'gui', profile })
  const doc = (n: number) => ({ name: `d${n}.md`, path: join(ROOT, 'web shop', `d${n}.md`), isDir: false, hidden: false, mtime: 1_700_000_000_000 })
  const task = (n: number) => ({ id: `t_${n}`, title: `Task ${n}`, assignee: 'neo', status: 'todo', comment_count: 0, latest_summary: null, board: 'shop' })
  const job = (n: number) => ({
    id: `j${n}`,
    name: `Job ${n}`,
    profile: n === 1 ? '' : 'trin',
    schedule_display: 'every day at 9:00',
    enabled: true,
    next_run_at: 1_700_000_000,
    last_run_at: n === 1 ? null : '2026-12-14T09:00:00Z',
    last_error: n === 3 ? 'boom' : null,
    latest_execution: null
  })
  const app = (n: number) => ({ slug: `app-${n}`, title: `App ${n}`, profile: 'neo', createdAt: 1, updatedAt: 1, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false })

  it('gives every kind of item with the keys that the read tools take', async () => {
    const items: ProjectItems = { sessions: [session(1), session(2, 'trin')], docs: [doc(1)], tasks: [task(1)], jobs: [job(1), job(2), job(3)] as never, apps: [app(1)], failed: [] }
    const { bots, projects } = make({ items: async () => items })
    const r = await bots.overview('neo', 's1', null)
    expect(projects.items).toHaveBeenCalledWith('p_a')
    expect(r).toEqual({
      project: { id: 'p_a', name: 'Web Shop', description: 'About Web Shop', folder: join(ROOT, 'web shop'), board: 'shop' },
      conversations: [
        { key: 'neo/s1', title: 'T1', bot: 'neo', last_active: new Date(1_700_000_001_000).toISOString() },
        { key: 'trin/s2', title: 'T2', bot: 'trin', last_active: new Date(1_700_000_002_000).toISOString() }
      ],
      documents: [{ path: 'web shop/d1.md', changed: new Date(1_700_000_000_000).toISOString() }],
      tasks: [{ key: 'shop/t_1', title: 'Task 1', column: 'todo', assignee: 'neo' }],
      jobs: [
        { key: 'default/j1', name: 'Job 1', bot: 'default', schedule: 'every day at 9:00', next_run: new Date(1_700_000_000_000).toISOString(), last_run: null, last_status: null },
        { key: 'trin/j2', name: 'Job 2', bot: 'trin', schedule: 'every day at 9:00', next_run: new Date(1_700_000_000_000).toISOString(), last_run: '2026-12-14T09:00:00Z', last_status: 'ok' },
        { key: 'trin/j3', name: 'Job 3', bot: 'trin', schedule: 'every day at 9:00', next_run: new Date(1_700_000_000_000).toISOString(), last_run: '2026-12-14T09:00:00Z', last_status: 'failed' }
      ],
      apps: [{ key: 'app-1', name: 'App 1' }],
      more: {},
      could_not_read: []
    })
  })

  it('shows at most 30 of a kind, and how many more there are', async () => {
    const many = Array.from({ length: 45 }, (_, i) => i)
    const items: ProjectItems = { ...empty(), sessions: many.map((n) => session(n)), tasks: many.slice(0, 30).map(task), apps: many.slice(0, 31).map(app) }
    const { bots } = make({ items: async () => items })
    const r = await bots.overview('neo', null, null, 'p_a')
    expect([r.conversations.length, r.tasks.length, r.apps.length]).toEqual([30, 30, 30])
    expect(r.conversations[0].key).toBe('neo/s0')
    expect(r.more).toEqual({ conversations: 15, apps: 1 })
  })

  it('names a source that could not be read, and still gives the others', async () => {
    const items: ProjectItems = { ...empty(), docs: [doc(1)], failed: ['sessions', 'docs', 'tasks', 'jobs', 'apps'] }
    const { bots } = make({ items: async () => items })
    const r = await bots.overview('neo', null, null, 'Garden')
    expect(r.could_not_read).toEqual(['conversations', 'documents', 'tasks', 'jobs', 'apps'])
    expect(r.documents).toHaveLength(1)
  })

  it('refuses as target does, and reads nothing then', async () => {
    const { bots, projects } = make({ context: false })
    expect(await err(bots.overview('neo', 's1', 'p_a'))).toBe(NAME_IT)
    expect(await err(bots.overview('neo', 's1', null, 'p_old'))).toBe(NO_SUCH)
    expect(projects.items).not.toHaveBeenCalled()
  })
})

/** A conversation as the engine stores it: `order: 'latest'` pages back from the newest, each page oldest first. */
function engine(o: { search?: Record<string, object[]>; rows?: Record<string, object[]>; down?: string[] } = {}) {
  return async (path: string, q: Record<string, unknown> = {}): Promise<unknown> => {
    const bot = String(q.profile)
    if (o.down?.includes(bot)) throw new EngineHttpError(503, 'busy')
    if (path === '/api/sessions/search') return { results: o.search?.[bot] ?? [] }
    const m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path)
    const rows = m ? o.rows?.[`${bot}/${decodeURIComponent(m[1])}`] : undefined
    if (!rows) throw new EngineHttpError(404, '')
    const end = rows.length - Number(q.offset ?? 0)
    return { messages: rows.slice(Math.max(0, end - Number(q.limit)), Math.max(0, end)) }
  }
}

const conv = (id: string, profile: string, lastActive: number, lineage?: string[]) => ({ id, title: `T ${id}`, preview: null, lastActive, source: 'gui', profile, ...(lineage ? { lineage } : {}) })

describe('BotProjects.search', () => {
  const items = (): ProjectItems => ({ ...empty(), sessions: [conv('s1', 'neo', 10), conv('s2', 'trin', 30, ['s2', 's2old']), conv('s3', 'neo', 20)] })
  const search = {
    neo: [
      { id: 's1', title: 'T s1', snippet: 'fresh >>>bread<<< a' },
      { id: 'x9', title: 'Elsewhere', snippet: 'bread of another project' },
      { id: 'newer', _lineage_ids: ['s3'], snippet: 'bread c' }
    ],
    trin: [{ id: 's2old', snippet: 'bread b' }],
    morph: [{ id: 'm1', snippet: 'bread m' }]
  }

  it('asks only the project\'s bots, and keeps only its conversations, newest first', async () => {
    const { bots, http } = make({ items: async () => items(), http: engine({ search }) })
    const r = await bots.search('neo', null, null, '  bread ', 'p_a')
    expect(http.mock.calls).toEqual([
      ['/api/sessions/search', { q: 'bread', profile: 'neo', limit: 100 }],
      ['/api/sessions/search', { q: 'bread', profile: 'trin', limit: 100 }]
    ])
    expect(r).toEqual({
      hits: [
        { key: 'trin/s2', title: 'T s2', bot: 'trin', snippet: 'bread b' },
        { key: 'neo/s3', title: 'T s3', bot: 'neo', snippet: 'bread c' },
        { key: 'neo/s1', title: 'T s1', bot: 'neo', snippet: 'fresh >>>bread<<< a' }
      ],
      could_not_read: []
    })
  })

  it('reads only the project\'s conversations, not the whole project page', async () => {
    const { bots, projects } = make({ items: async () => items(), http: engine({ search }) })
    await bots.search('neo', null, null, 'bread', 'p_a')
    expect(projects.projectSessions).toHaveBeenCalledWith('p_a')
    expect(projects.items).not.toHaveBeenCalled()
  })

  it('gives at most 10 hits', async () => {
    const many = Array.from({ length: 14 }, (_, n) => conv(`c${n}`, 'neo', n))
    const { bots } = make({ items: async () => ({ ...empty(), sessions: many }), http: engine({ search: { neo: many.map((c) => ({ id: c.id, snippet: 'x' })) } }) })
    const r = await bots.search('neo', null, null, 'x', 'p_a')
    expect(r.hits.map((h) => h.key)).toEqual(['neo/c13', 'neo/c12', 'neo/c11', 'neo/c10', 'neo/c9', 'neo/c8', 'neo/c7', 'neo/c6', 'neo/c5', 'neo/c4'])
  })

  it('refuses an empty query, and reads nothing then', async () => {
    const { bots, projects, http } = make({ items: async () => items(), http: engine({ search }) })
    for (const q of ['', '   ']) expect(await err(bots.search('neo', null, null, q, 'p_a'))).toBe('Give a search text (query).')
    expect(projects.items).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it('names a bot whose conversations could not be searched, and the list of conversations that could not be read', async () => {
    const { bots } = make({ items: async () => ({ ...items(), failed: ['sessions'] }), http: engine({ search, down: ['trin'] }) })
    const r = await bots.search('neo', null, null, 'bread', 'p_a')
    expect(r.hits.map((h) => h.key)).toEqual(['neo/s3', 'neo/s1'])
    expect(r.could_not_read).toEqual(['conversations', 'trin'])
  })
})

describe('BotProjects.readConversation', () => {
  const row = (id: number, role: string, content: unknown, o: object = {}) => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id, ...o })
  /** 60 rows; between 41 and 50 the noise that is left out, and one very long message. */
  const rows = () =>
    Array.from({ length: 60 }, (_, i) => {
      const id = i + 1
      if (id === 44) return row(id, 'assistant', '', { tool_calls: [{ id: 'c1', function: { name: 'web', arguments: '{}' } }] })
      if (id === 45) return row(id, 'tool', 'tool output', { tool_name: 'web', tool_call_id: 'c1' })
      if (id === 46) return row(id, 'system', 'a note')
      if (id === 47) return row(id, 'user', 'hidden', { display_kind: 'hidden' })
      if (id === 48) return row(id, 'assistant', 'the answer', { reasoning: 'thinking hard' })
      if (id === 50) return row(id, 'user', 'x'.repeat(50_000))
      return row(id, id % 2 ? 'user' : 'assistant', [{ type: 'text', text: `m${id}` }])
    })
  const items = (): ProjectItems => ({ ...empty(), sessions: [conv('s1', 'neo', 10, ['s1', 's1old']), conv('s2', 'trin', 30)] })
  const setup = (o: { rows?: Record<string, object[]>; failed?: boolean } = {}) =>
    make({ items: async (id) => (id === 'p_a' ? { ...items(), failed: o.failed ? ['sessions'] : [] } : empty()), http: engine({ rows: o.rows ?? { 'neo/s1': rows(), 'trin/s2': rows().slice(0, 5) } }) })

  it('refuses a key that is not in the project before reading anything', async () => {
    const { bots, http } = setup()
    for (const key of ['neo/s9', 'trin/s1', 's1', 'neo/', '', 'morph/s1']) expect(await err(bots.readConversation('neo', null, null, key, {}, 'p_a')), key).toBe('That is not in the project "Web Shop".')
    expect(await err(bots.readConversation('neo', null, null, 'neo/s1', {}, 'p_b'))).toBe('That is not in the project "Garden".')
    expect(http).not.toHaveBeenCalled()
  })

  it('asks about that one conversation, never for the whole project page', async () => {
    const { bots, projects } = setup()
    await bots.readConversation('neo', null, null, 'neo/s1old', {}, 'p_a')
    expect(await err(bots.readConversation('neo', null, null, 'neo/s9', {}, 'p_a'))).toBe('That is not in the project "Web Shop".')
    expect(projects.projectSession.mock.calls).toEqual([
      ['p_a', 'neo', 's1old'],
      ['p_a', 'neo', 's9']
    ])
    expect(projects.items).not.toHaveBeenCalled()
  })

  it('when the project\'s conversations could not be read, says so instead', async () => {
    const { bots, http } = setup({ failed: true })
    expect(await err(bots.readConversation('neo', null, null, 'neo/s9', {}, 'p_a'))).toMatch(/cannot be read now/)
    expect(http).not.toHaveBeenCalled()
  })

  it('gives the latest 20 messages, without tool calls and reasoning, each cut to 1500 characters', async () => {
    const { bots, http } = setup()
    const r = await bots.readConversation('neo', null, null, 'neo/s1', {}, 'Web Shop')
    expect(http.mock.calls[0]).toEqual(['/api/sessions/s1/messages', { profile: 'neo', order: 'latest', limit: 20, include_compacted: false, inline_images: false }])
    expect(r).toMatchObject({ key: 'neo/s1', title: 'T s1', bot: 'neo', earlier: true })
    expect(r.messages).toHaveLength(20)
    const ids = r.messages.map((m) => m.id)
    expect(ids.at(-1)).toBe(60)
    for (const gone of [44, 45, 46, 47]) expect(ids).not.toContain(gone)
    expect(r.messages.find((m) => m.id === 48)).toEqual({ id: 48, role: 'assistant', at: new Date((1_700_000_000 + 48) * 1000).toISOString(), text: 'the answer' })
    expect(r.messages.find((m) => m.id === 59)!.text).toBe('m59')
    const long = r.messages.find((m) => m.id === 50)!.text
    expect([long.length, long.endsWith('…')]).toEqual([1500, true])
    expect(JSON.stringify(r)).not.toMatch(/thinking hard|tool output|a note|hidden/)
  })

  it('earlier is false when nothing older is there', async () => {
    const { bots } = setup()
    const r = await bots.readConversation('trin', null, null, 'trin/s2', {}, 'p_a')
    expect(r.messages.map((m) => m.id)).toEqual([1, 2, 3, 4, 5])
    expect(r.earlier).toBe(false)
  })

  it('before pages back from a message', async () => {
    const { bots } = setup()
    const first = await bots.readConversation('neo', null, null, 'neo/s1', {}, 'p_a')
    const back = await bots.readConversation('neo', null, null, 'neo/s1', { before: first.messages[0].id }, 'p_a')
    expect(back.messages.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => first.messages[0].id - 20 + i))
    expect(back.earlier).toBe(true)
    const start = await bots.readConversation('neo', null, null, 'neo/s1', { before: 15 }, 'p_a')
    expect(start.messages.map((m) => m.id)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1))
    expect(start.earlier).toBe(false)
  })

  it('around gives the window with that message in its middle', async () => {
    const { bots } = setup()
    const r = await bots.readConversation('neo', null, null, 'neo/s1', { around: 20 }, 'p_a')
    expect(r.messages.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 11))
    expect(r.earlier).toBe(true)
    const early = await bots.readConversation('neo', null, null, 'neo/s1', { around: 3 }, 'p_a')
    expect(early.messages.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(early.earlier).toBe(false)
  })

  it('refuses a message that is not in the conversation, and both before and around', async () => {
    const { bots } = setup()
    expect(await err(bots.readConversation('neo', null, null, 'neo/s1', { before: 999 }, 'p_a'))).toMatch(/no message 999/)
    expect(await err(bots.readConversation('neo', null, null, 'neo/s1', { before: 3, around: 3 }, 'p_a'))).toBe('Give before or around, not both.')
  })

  it('takes an older id of the conversation, and reads the one that the overview gives', async () => {
    const { bots, http } = setup()
    const r = await bots.readConversation('neo', null, null, 'neo/s1old', {}, 'p_a')
    expect(r.key).toBe('neo/s1')
    expect(http.mock.calls[0][0]).toBe('/api/sessions/s1/messages')
  })

  it('a conversation that cannot be read now is said so, not shown empty', async () => {
    const { bots } = make({ items: async () => items(), http: engine({ down: ['neo'] }) })
    expect(await err(bots.readConversation('neo', null, null, 'neo/s1', {}, 'p_a'))).toBe('That conversation cannot be read now. Try again later.')
  })
})

describe('BotProjects.jobRuns', () => {
  const job = (id: string, profile: string) => ({ id, name: `Job ${id}`, profile, schedule_display: 'daily', enabled: true, next_run_at: null, last_run_at: null, last_error: null, latest_execution: null })
  const items = (): ProjectItems => ({ ...empty(), jobs: [job('j1', 'neo'), job('j2', '')] as never })
  const run = (id: string, o: object = {}) => ({ id, source: 'cron', title: id, preview: `preview of ${id}`, started_at: 1_700_000_000, ended_at: 1_700_000_060, is_active: false, ...o })
  const msg = (id: number, role: string, content: string, o: object = {}) => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id, ...o })
  const runs = () => [
    run('r1'),
    run('r2', { ended_at: null, is_active: true }),
    run('r3'),
    run('cron_output:r4', { source: 'cron_output' }),
    run('r5'),
    run('r6')
  ]
  const rows = {
    'neo/r1': [msg(1, 'user', 'go'), msg(2, 'assistant', 'first answer'), msg(3, 'assistant', 'the result'), msg(4, 'tool', 'tool output')],
    'neo/r2': [msg(1, 'user', 'go'), msg(2, 'assistant', 'y'.repeat(10_000))],
    'neo/r3': [msg(1, 'user', 'only the prompt')],
    'neo/r5': [msg(1, 'user', 'go'), msg(2, 'assistant', 'done', { reasoning: 'thinking hard' })]
  }
  const setup = (o: { failed?: boolean; runs?: () => Promise<unknown[]>; down?: string[] } = {}) =>
    make({
      items: async (id) => (id === 'p_a' ? { ...items(), failed: o.failed ? ['jobs'] : [] } : empty()),
      http: engine({ rows, down: o.down }),
      runs: o.runs ?? (async () => runs())
    })

  it('gives the latest 5 runs of a project job, each with the last thing the bot said in it', async () => {
    const { bots, runs: asked } = setup()
    const r = await bots.jobRuns('trin', null, null, 'neo/j1', 'p_a')
    expect(asked).toHaveBeenCalledWith('j1', 5, 'neo')
    expect(r.key).toBe('neo/j1')
    expect(r.name).toBe('Job j1')
    expect(r.runs).toHaveLength(5)
    expect(r.runs[0]).toEqual({ id: 'r1', started: new Date(1_700_000_000_000).toISOString(), ended: new Date(1_700_000_060_000).toISOString(), active: false, status: 'ended', output: 'the result' })
    expect(r.runs[1]).toMatchObject({ id: 'r2', ended: null, active: true })
    const long = r.runs[1].output!
    expect([long.length, long.endsWith('…')]).toEqual([3000, true])
    expect(r.runs[4].output).toBe('done')
    expect(JSON.stringify(r)).not.toMatch(/thinking hard|tool output|r6/)
  })

  it('falls back to the run\'s preview when its messages cannot be read or have no answer', async () => {
    const { bots, http } = setup({ down: ['neo'] })
    const r = await bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(r.runs.map((x) => x.output)).toEqual(['preview of r1', 'preview of r2', 'preview of r3', 'preview of cron_output:r4', 'preview of r5'])
    const fine = await setup().bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(fine.runs[2].output).toBe('preview of r3')
    // An output document is no conversation: it is not read as one.
    expect(http.mock.calls.some(([path]) => String(path).includes('cron_output'))).toBe(false)
  })

  it('gives each run the engine\'s outcome, else running or ended', async () => {
    const outcomes = [
      run('a', { title: 'FAILED · quota' }),
      run('b', { title: 'CANCELLED · stopped' }),
      run('c', { title: 'COMPLETED · Daily report' }),
      run('d', { is_active: true, ended_at: null }),
      run('e', { title: 'Plain session title' })
    ]
    const { bots } = setup({ runs: async () => outcomes })
    const r = await bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(r.runs.map((x) => [x.id, x.status])).toEqual([
      ['a', 'failed'],
      ['b', 'failed'],
      ['c', 'ok'],
      ['d', 'running'],
      ['e', 'ended']
    ])
  })

  it('reads a run\'s output from its newest end: one page when the answer is there, at most two, never the whole run', async () => {
    const tools = (from: number, n: number) => Array.from({ length: n }, (_, i) => msg(from + i, 'tool', `tool output ${from + i}`))
    const near = [msg(1, 'user', 'go'), msg(2, 'assistant', 'old answer'), ...tools(3, 60), msg(63, 'assistant', 'the newest answer'), ...tools(64, 5)]
    const far = [msg(1, 'user', 'go'), msg(2, 'assistant', 'buried answer'), ...tools(3, 60)]
    const second = [msg(1, 'user', 'go'), ...tools(2, 30), msg(32, 'assistant', 'on page two'), ...tools(33, 25)]
    const { bots, http } = make({
      items: async () => items(),
      http: engine({ rows: { 'neo/near': near, 'neo/far': far, 'neo/second': second } }),
      runs: async () => [run('near'), run('far'), run('second')]
    })
    const r = await bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(r.runs.map((x) => x.output)).toEqual(['the newest answer', 'preview of far', 'on page two'])
    const pages = (id: string) => http.mock.calls.filter(([path]) => path === `/api/sessions/${id}/messages`).length
    expect([pages('near'), pages('far'), pages('second')]).toEqual([1, 2, 2])
  })

  it('a long preview is cut to 3000 characters too', async () => {
    const { bots } = setup({ runs: async () => [run('cron_output:x', { source: 'cron_output', preview: 'p'.repeat(5000) })] })
    const r = await bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(r.runs[0].output!.length).toBe(3000)
  })

  it('takes the main bot\'s job by its key', async () => {
    const { bots, runs: asked } = setup()
    const r = await bots.jobRuns('neo', null, null, 'default/j2', 'p_a')
    expect(r.key).toBe('default/j2')
    expect(asked).toHaveBeenCalledWith('j2', 5, 'default')
  })

  it('refuses a job that is not in the project before reading anything', async () => {
    const { bots, runs: asked, http } = setup()
    for (const key of ['neo/j2', 'trin/j1', 'j1', 'neo/', '', 'neo/j9']) expect(await err(bots.jobRuns('neo', null, null, key, 'p_a')), key).toBe('That is not in the project "Web Shop".')
    expect(await err(bots.jobRuns('neo', null, null, 'neo/j1', 'p_b'))).toBe('That is not in the project "Garden".')
    expect(await err(bots.jobRuns('neo', null, null, 'neo/j1', 'p_old'))).toBe(NO_SUCH)
    expect(asked).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it('asks about that one job, never for the whole project page', async () => {
    const { bots, projects } = setup()
    await bots.jobRuns('neo', null, null, 'neo/j1', 'p_a')
    expect(await err(bots.jobRuns('neo', null, null, 'trin/j1', 'p_a'))).toBe('That is not in the project "Web Shop".')
    expect(projects.projectJob.mock.calls).toEqual([
      ['p_a', 'neo', 'j1'],
      ['p_a', 'trin', 'j1']
    ])
    expect(projects.items).not.toHaveBeenCalled()
  })

  it('says when the jobs or the runs cannot be read now', async () => {
    expect(await err(setup({ failed: true }).bots.jobRuns('neo', null, null, 'neo/j9', 'p_a'))).toMatch(/jobs cannot be read now/)
    const down = setup({ runs: async () => Promise.reject(new Error('engine down')) })
    expect(await err(down.bots.jobRuns('neo', null, null, 'neo/j1', 'p_a'))).toBe('The runs of that job cannot be read now. Try again later.')
  })
})

describe('BotProjects.task', () => {
  const card = (id: string, board: string) => ({ id, title: `Task ${id}`, assignee: 'neo', status: 'todo', comment_count: 0, latest_summary: null, board })
  const items = (): ProjectItems => ({ ...empty(), tasks: [card('t_1', 'shop'), card('t_2', 'garden')] })
  const comment = (n: number, body = `c${n}`) => ({ id: n, task_id: 't_1', author: n % 2 ? 'neo' : 'Anna', body, created_at: 1_700_000_000 + n })
  const detail = (comments = Array.from({ length: 25 }, (_, i) => comment(25 - i))) => ({
    task: { id: 't_1', title: 'Bake bread', status: 'doing', body: 'At 220 degrees.', assignee: 'trin' },
    comments: comments.map((c) => (c.id === 24 ? { ...c, body: 'z'.repeat(5000) } : c)),
    attachments: []
  })
  // garden/t_2 was put into the project; shop/t_2 was moved out of the project of its board.
  const setup = (o: { failed?: boolean; detail?: () => Promise<unknown> } = {}) =>
    make({
      items: async (id) => (id === 'p_a' ? { ...items(), failed: o.failed ? ['tasks'] : [] } : empty()),
      taskDetail: o.detail ?? (async () => detail()),
      taskLinks: { 'garden/t_2': 'p_a', 'shop/t_2': 'p_b' }
    })

  it('gives a project task with its latest 20 comments, oldest first, each cut to 1500 characters', async () => {
    const { bots, taskDetail } = setup()
    const r = await bots.task('neo', null, null, 'shop/t_1', 'p_a')
    expect(taskDetail).toHaveBeenCalledWith('shop', 't_1')
    expect(r).toMatchObject({ key: 'shop/t_1', title: 'Bake bread', body: 'At 220 degrees.', column: 'doing', assignee: 'trin' })
    expect(r.comments).toHaveLength(20)
    expect(r.comments.map((c) => c.text)[0]).toBe('c6')
    expect(r.comments.at(-1)).toEqual({ author: 'neo', at: new Date(1_700_000_025_000).toISOString(), text: 'c25' })
    const long = r.comments.find((c) => c.text.startsWith('z'))!.text
    expect([long.length, long.endsWith('…')]).toEqual([1500, true])
  })

  it('a long body is cut to 4000 characters', async () => {
    const { bots } = setup({ detail: async () => ({ task: { id: 't_1', title: 'T', status: 'todo', body: 'b'.repeat(9000) }, comments: [], attachments: [] }) })
    const body = (await bots.task('neo', null, null, 'shop/t_1', 'p_a')).body!
    expect([body.length, body.endsWith('…')]).toEqual([4000, true])
  })

  it('an empty body and no assignee are null', async () => {
    const { bots } = setup({ detail: async () => ({ task: { id: 't_1', title: 'T', status: 'todo' }, comments: [], attachments: [] }) })
    expect(await bots.task('neo', null, null, 'shop/t_1', 'p_a')).toEqual({ key: 'shop/t_1', title: 'T', body: null, column: 'todo', assignee: null, comments: [] })
  })

  it('refuses a task that is not in the project before reading anything', async () => {
    const { bots, taskDetail } = setup()
    for (const key of ['garden/t_1', 'shop/t_2', 't_1', 'shop/', '']) expect(await err(bots.task('neo', null, null, key, 'p_a')), key).toBe('That is not in the project "Web Shop".')
    expect(await err(bots.task('neo', null, null, 'shop/t_1', 'Garden'))).toBe('That is not in the project "Garden".')
    expect(taskDetail).not.toHaveBeenCalled()
  })

  it('asks about that one task, never for the whole project page; one linked to the project from another board is in it', async () => {
    const { bots, projects, taskDetail } = setup()
    expect(await bots.task('neo', null, null, 'garden/t_2', 'p_a')).toMatchObject({ key: 'garden/t_2' })
    expect(taskDetail).toHaveBeenCalledWith('garden', 't_2')
    expect(projects.items).not.toHaveBeenCalled()
  })

  it('a task that is not there, or is archived, is not in the project', async () => {
    const gone = setup({ detail: async () => Promise.reject(new EngineHttpError(404, '{"detail":"task not found"}')) })
    expect(await err(gone.bots.task('neo', null, null, 'shop/t_9', 'p_a'))).toBe('That is not in the project "Web Shop".')
    const none = setup({ detail: async () => ({ task: null, comments: [], attachments: [] }) })
    expect(await err(none.bots.task('neo', null, null, 'shop/t_9', 'p_a'))).toBe('That is not in the project "Web Shop".')
    const archived = setup({ detail: async () => ({ ...detail(), task: { id: 't_1', title: 'Old', status: 'archived' } }) })
    expect(await err(archived.bots.task('neo', null, null, 'shop/t_1', 'p_a'))).toBe('That is not in the project "Web Shop".')
  })

  it('says when the task cannot be read now', async () => {
    expect(await err(setup({ detail: async () => Promise.reject(new Error('down')) }).bots.task('neo', null, null, 'shop/t_1', 'p_a'))).toBe('That task cannot be read now. Try again later.')
  })
})
