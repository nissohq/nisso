// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createDocsService, type DocsService } from '../docs/service'
import { EngineHttpError } from '../engine-api/http'
import { createFsService } from '../files/fs-service'
import { InboxStore } from '../inbox/store'
import { BotProjects } from '../projects/bots'
import { ProjectProposals } from '../projects/proposals'
import { ProjectsService, type ProjectsDeps } from '../projects/service'
import { ProjectStore } from '../projects/store'
import { StateFile } from '../state-file'
import { PROJECT_TOOL_NAMES, type ProjectToolsService } from './project-tools'
import { startAppMcp } from './server'

const GUEST = 'share-0123456789abcdef'
let tmp: string
let root: string
let docs: DocsService
const stops: (() => unknown)[] = []
beforeEach(() => {
  tmp = mkdtempSync(join(os.tmpdir(), 'project-tools-'))
  root = join(tmp, 'docs')
  mkdirSync(root)
  docs = createDocsService({ home: tmp, dataDir: join(tmp, 'data'), places: async () => [{ label: 'Docs', path: root }], trash: async () => undefined })
  for (const m of ['info', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined)
})
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s()
  docs.stop()
  vi.restoreAllMocks()
  rmSync(tmp, { recursive: true, force: true })
})

async function setup(o: { apps?: boolean; context?: boolean } = {}) {
  const sessions: Record<string, Record<string, object>> = {
    neo: { s1: { id: 's1', parent_session_id: null }, sub: { id: 'sub', parent_session_id: 's1', source: 'tool' } },
    trin: { s9: { id: 's9', parent_session_id: null } }
  }
  const boards: Record<string, string[]> = { main: ['t_1', 't_2'], shop: ['t_2', 't_3'] }
  const search: Record<string, object[]> = { neo: [{ id: 's1', snippet: 'about bread' }, { id: 'sub', snippet: 'bread elsewhere' }], trin: [{ id: 's9', snippet: 'bread too' }] }
  const msg = (id: number, role: string, content: string) => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id })
  const transcripts: Record<string, object[]> = {
    'neo/s1': [msg(1, 'user', 'Bake bread?'), msg(2, 'tool', 'oven: 220'), msg(3, 'assistant', 'Yes, at 220.')],
    'trin/s9': [msg(1, 'user', 'secret')],
    'neo/r1': [msg(1, 'user', 'Check the oven.'), msg(2, 'assistant', 'The oven is at 220.')]
  }
  const runs: Record<string, object[]> = {
    'neo/j1': [
      { id: 'r1', source: 'cron', title: 'r1', preview: 'Check', started_at: 1_700_000_000, ended_at: 1_700_000_060, is_active: false },
      { id: 'cron_output:r0', source: 'cron_output', title: 'r0', preview: 'Earlier output', started_at: 1_699_000_000, ended_at: null, is_active: false }
    ]
  }
  const comment = (n: number) => ({ id: n, task_id: 't_1', author: 'neo', body: `comment ${n}`, created_at: 1_700_000_000 + n })
  const made: { slug: string; profile: string }[] = [{ slug: 'mine', profile: 'neo' }, { slug: 'hers', profile: 'trin' }]
  const store = new ProjectStore(new StateFile(join(tmp, 'data', 'nisso-projects.json')))
  const inbox = new InboxStore(new StateFile(join(tmp, 'data', 'state.json')))
  const list = (dir: string) => createFsService(tmp).listDir(dir, false)
  const deps = {
    store,
    inbox,
    http: {
      get: vi.fn(async (path: string, q?: { profile?: string; limit?: number; offset?: number }) => {
        const bot = q?.profile ?? ''
        if (path === '/api/sessions/search') return { results: search[bot] ?? [] }
        const m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path)
        if (m) {
          const all = transcripts[`${bot}/${m[1]}`]
          if (!all) return Promise.reject(new EngineHttpError(404, ''))
          const end = all.length - (q?.offset ?? 0)
          return { messages: all.slice(Math.max(0, end - (q?.limit ?? 0)), Math.max(0, end)) }
        }
        const row = sessions[bot]?.[path.split('/').pop()!]
        return row ?? Promise.reject(new EngineHttpError(404, ''))
      })
    },
    home: {
      boards: vi.fn(async () => Object.keys(boards).map((slug) => ({ slug, name: slug, total: 1 }))),
      board: vi.fn(async (slug: string) => ({ columns: [{ name: 'todo', tasks: boards[slug].map((id) => ({ id, title: `Title of ${id}` })) }] }))
    },
    cron: { cronJobs: vi.fn(async () => [{ id: 'j1', name: 'Oven check', profile: 'neo' }, { id: 'j9', profile: 'trin' }]) },
    chat: { sessionsPage: async () => ({ sessions: [], state: 'ready' }), sessionById: async (id: string, profile: string) => (sessions[profile]?.[id] ? { id, profile } : null) },
    apps: () => (o.apps === false ? null : { views: async () => [], store: { list: () => made } }),
    docs: { root: () => root, list, names: list, home: tmp, move: docs.move },
    projectContext: () => o.context ?? true
  } as unknown as ProjectsDeps & { store: ProjectStore }
  const projects = new ProjectsService(deps)
  const proposals = new ProjectProposals({ store, projects, inbox })
  let version = 1
  const mcp = await startAppMcp({
    config: { port: 0, secret: 'f'.repeat(64) },
    saveConfig: () => undefined,
    port0: true,
    asks: { message: vi.fn(), ask: vi.fn(), getAnswer: vi.fn(), pendingAnswers: vi.fn() },
    profiles: () => ['neo', 'trin', GUEST],
    docs: { service: docs, home: tmp },
    apps: {
      publishApp: async (_p, i) => ({ slug: i.slug ?? 'new', title: i.title, version: version++, url: null }),
      listApps: () => [],
      unpublishApp: async () => undefined
    },
    projects: new BotProjects({
      ...deps,
      projects,
      proposals,
      runs: vi.fn(async (jobId: string, _limit: number, profile: string) => (runs[`${profile}/${jobId}`] ?? []) as never),
      taskDetail: vi.fn(async (board: string, id: string) => ({
        task: { id, title: `Title of ${id}`, status: 'todo', body: `Body of ${board}/${id}`, assignee: 'neo' },
        comments: Array.from({ length: 22 }, (_, i) => comment(i + 1)),
        attachments: []
      }))
    })
  })
  stops.push(() => mcp.stop())
  const connect = async (profile: string | null = 'neo') => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(profile ? mcp.urlFor(profile) : mcp.url)))
    stops.push(() => client.close())
    return client
  }
  const call = async (name: string, args: Record<string, unknown> = {}, profile = 'neo') => {
    const r = (await (await connect(profile)).callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text)
  }
  const tools = async (profile: string | null = 'neo') => (await (await connect(profile)).listTools()).tools
  return { store, inbox, projects, proposals, deps, call, tools }
}

describe('the project tools', () => {
  it('are exactly these, and cannot create or decide', async () => {
    const { tools } = await setup()
    expect([...PROJECT_TOOL_NAMES].sort()).toEqual([
      'add_to_project',
      'list_projects',
      'project_overview',
      'propose_project',
      'read_project_conversation',
      'read_project_job_runs',
      'read_project_task',
      'search_project_conversations'
    ])
    expectTypeOf<keyof ProjectToolsService>().toEqualTypeOf<'list' | 'propose' | 'add' | 'overview' | 'search' | 'readConversation' | 'jobRuns' | 'task'>()
    const all = await tools()
    expect(all.map((t) => t.name).filter((n) => /project/.test(n)).sort()).toEqual([...PROJECT_TOOL_NAMES].sort())
    expect(all.find((t) => t.name === 'propose_project')!.description).toContain(
      'This does not create the project. Only Anna can, by pressing the button on the card. Never say that the project exists before list_projects shows it.'
    )
    expect(JSON.stringify(all)).not.toContain('_nisso_session')
  })

  it('are not there while the projects are off, for a guest, or on the url without a bot', async () => {
    const { tools, projects } = await setup()
    const has = async (p: string | null) => (await tools(p)).some((t) => (PROJECT_TOOL_NAMES as readonly string[]).includes(t.name))
    expect([await has('neo'), await has(GUEST), await has(null)]).toEqual([true, false, false])
    await projects.setEnabled(false)
    expect(await has('neo')).toBe(false)
  })
})

describe('propose_project', () => {
  it('creates nothing, whatever the bot says', async () => {
    const { call, store, inbox } = await setup()
    const forged = { create: true, approve: true, approved: true, decide: { create: true }, status: 'created', projectId: 'p_1', profile: 'trin', color: '#b3261e' }
    const r = await call('propose_project', { name: ' Web  shop ', description: 'Bread.', ...forged, _nisso_session: 's1' })
    expect(r).toEqual({ proposal_id: expect.any(String), status: 'waiting_for_owner' })
    expect(store.list()).toEqual([])
    expect(store.proposals()).toEqual([
      { id: r.proposal_id, profile: 'neo', session: 's1', name: 'Web shop', description: 'Bread.', color: '#126fd4', items: [], docs: [], status: 'waiting', at: expect.any(Number) }
    ])
    expect(inbox.items().map((i) => i.key)).toEqual([`project:${r.proposal_id}`])
    expect((await call('list_projects')).projects).toEqual([])
  })

  it('takes the conversation, the documents and the tasks along', async () => {
    writeFileSync(join(root, 'plan.md'), '#')
    const { call, store, proposals } = await setup()
    const r = await call('propose_project', { name: 'A', include_this_conversation: true, documents: [join(root, 'plan.md'), '~/docs/plan.md', 'b.md'], tasks: ['t_1', 'shop/t_2', 'main/t_1'], _nisso_session: 's1' })
    expect(store.proposals()[0]).toMatchObject({
      items: [{ kind: 'session', key: 'neo/s1' }, { kind: 'task', key: 'main/t_1' }, { kind: 'task', key: 'shop/t_2' }],
      docs: ['plan.md', 'b.md'],
      titles: { 'main/t_1': 'Title of t_1', 'shop/t_2': 'Title of t_2' }
    })
    const done = await proposals.decide(r.proposal_id, { create: true })
    expect(done.left).toEqual(['b.md'])
    expect(await call('list_projects', { _nisso_session: 's1' })).toEqual({
      projects: [{ id: done.projectId, name: 'A', description: '', folder: join(root, 'a'), board: null }],
      this_conversation: done.projectId
    })
  })

  it('answers what is wrong, and then nothing waits', async () => {
    const { call, store, deps } = await setup()
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ name: ' ' }, /1 to 60/],
      [{ name: '\u200b' }, /1 to 60/],
      [{ name: 'x'.repeat(61) }, /1 to 60/],
      [{ name: 'A', description: 'x'.repeat(4001) }, /at most 4000/],
      [{ name: 'A', description: 5 }, /must be text/],
      [{ name: 'A', documents: 'plan.md' }, /documents must be a list/],
      [{ name: 'A', tasks: ['t_0'] }, /no task "t_0"/],
      [{ name: 'A', tasks: ['none/t_1'] }, /no task "none\/t_1"/],
      [{ name: 'A', tasks: ['t_2'] }, /several boards \(main, shop\)/]
    ]
    for (const [args, error] of refused) expect((await call('propose_project', args)).error, JSON.stringify(args).slice(0, 60)).toMatch(error)
    vi.mocked(deps.home.boards).mockRejectedValueOnce(new Error('down'))
    expect((await call('propose_project', { name: 'A', tasks: ['t_1'] })).error).toMatch(/cannot be read now/)
    expect(store.proposals()).toEqual([])
    // None of them counted.
    for (let n = 0; n < 10; n++) expect((await call('propose_project', { name: `N${n}` })).error).toBeUndefined()
    expect((await call('propose_project', { name: 'one more' })).error).toMatch(/this hour/)
    expect((await call('propose_project', { name: 'A' }, 'trin')).error).toBeUndefined()
  })

  it('without a stamp (an old engine pack) only the conversation cannot be taken along', async () => {
    const { call, store } = await setup()
    for (const stamp of [{}, { _nisso_session: '' }, { _nisso_session: 7 }, { _nisso_session: '../x y' }]) {
      expect((await call('propose_project', { name: 'A', include_this_conversation: true, ...stamp })).error).toMatch(/not known which conversation/)
    }
    expect((await call('propose_project', { name: 'A', tasks: ['t_1'] })).status).toBe('waiting_for_owner')
    expect(store.proposals()).toMatchObject([{ session: null, items: [{ kind: 'task', key: 'main/t_1' }] }])
    expect(await call('list_projects')).toEqual({ projects: [], this_conversation: null })
  })

  it('a sub-agent speaks for the conversation that it works for', async () => {
    const { call, store } = await setup()
    await call('propose_project', { name: 'A', include_this_conversation: true, _nisso_session: 'sub' })
    expect(store.proposals()).toMatchObject([{ session: 's1', items: [{ kind: 'session', key: 'neo/s1' }] }])
  })
})

describe('an engine that does not tell the bots their project', () => {
  const IN_PROJECT = /folder of that project/
  const pathOf = async (tools: () => Promise<{ name: string; inputSchema: unknown }[]>, name: string) => JSON.stringify((await tools()).find((t) => t.name === name)!.inputSchema)

  it('the document tools promise nothing of a project folder; with one that does, they do', async () => {
    for (const context of [false, true]) {
      const { tools } = await setup({ context })
      for (const name of ['doc_write', 'doc_append']) expect(await pathOf(tools, name), `${name} ${context}`).toMatch(context ? IN_PROJECT : /^(?!.*folder of that project)/)
    }
  })

  it('what the call says of its conversation and project is not believed', async () => {
    const { call, projects, store } = await setup({ context: false })
    const { id } = await projects.create({ name: 'A' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    for (const stamp of [{ _nisso_session: 's1' }, { _nisso_session: 'run', _nisso_project: id }]) {
      expect((await call('doc_write', { path: 'x.md', content: 'x', ...stamp })).error).toMatch(/Invalid/)
      expect((await call('list_projects', stamp)).this_conversation).toBeNull()
    }
    await call('publish_app', { path: 'p', title: 'T', _nisso_session: 's1', _nisso_project: id })
    expect(store.linkState({ kind: 'app', key: 'new' })).toBeUndefined()
    expect((await call('doc_write', { path: join(root, 'y.md'), content: 'out', _nisso_session: 's1' })).path).toBe(join(root, 'y.md'))
  })

  it('propose_project works, only without the conversation', async () => {
    const { call, store } = await setup({ context: false })
    const r = await call('propose_project', { name: 'A', include_this_conversation: true, tasks: ['t_1'], _nisso_session: 's1' })
    expect(r).toEqual({ proposal_id: expect.any(String), status: 'waiting_for_owner' })
    expect(store.proposals()).toMatchObject([{ session: null, items: [{ kind: 'task', key: 'main/t_1' }] }])
  })
})

describe('project_overview', () => {
  it('gives what the project holds, by the conversation\'s project or by name', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'Web Shop', description: 'Bread.' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    mkdirSync(join(root, 'web-shop'))
    writeFileSync(join(root, 'web-shop', 'plan.md'), '#')
    const r = await call('project_overview', { _nisso_session: 's1' })
    expect(r).toMatchObject({
      project: { id, name: 'Web Shop', description: 'Bread.', folder: join(root, 'web-shop'), board: null },
      conversations: [{ key: 'neo/s1', bot: 'neo' }],
      documents: [{ path: join('web-shop', 'plan.md') }],
      tasks: [],
      jobs: [],
      apps: [],
      more: {},
      could_not_read: []
    })
    expect(await call('project_overview', { project: 'web shop' }, 'trin')).toEqual(r)
    expect((await call('project_overview', {})).error).toBe('Name the project (project): an id or name from list_projects.')
    expect((await call('project_overview', { project: 'p_x' })).error).toBe('There is no such project. Use an id or name from list_projects.')
  })

  it('is not there for a guest', async () => {
    const { tools, call, projects } = await setup()
    await projects.create({ name: 'A' })
    expect((await tools()).some((t) => t.name === 'project_overview')).toBe(true)
    expect((await tools(GUEST)).some((t) => t.name === 'project_overview')).toBe(false)
    expect((await call('project_overview', { project: 'A' }, GUEST)).error).toMatch(/not found/i)
  })
})

describe('search_project_conversations and read_project_conversation', () => {
  it('search only the project\'s conversations, of every bot in it', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'Bakery' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    expect(await call('search_project_conversations', { query: 'bread', _nisso_session: 's1' })).toEqual({
      hits: [{ key: 'neo/s1', title: null, bot: 'neo', snippet: 'about bread' }],
      could_not_read: []
    })
    expect((await call('search_project_conversations', { query: ' ', project: 'Bakery' })).error).toBe('Give a search text (query).')
    expect((await call('search_project_conversations', { query: 'bread' })).error).toBe('Name the project (project): an id or name from list_projects.')
  })

  it('read a conversation of the project, without its tool rows, and nothing outside it', async () => {
    const { call, projects, deps } = await setup()
    const { id } = await projects.create({ name: 'Bakery' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    const r = await call('read_project_conversation', { key: 'neo/s1', project: 'bakery' }, 'trin')
    expect(r).toEqual({
      key: 'neo/s1',
      title: null,
      bot: 'neo',
      messages: [
        { id: 1, role: 'user', at: new Date(1_700_000_001_000).toISOString(), text: 'Bake bread?' },
        { id: 3, role: 'assistant', at: new Date(1_700_000_003_000).toISOString(), text: 'Yes, at 220.' }
      ],
      earlier: false
    })
    expect((await call('read_project_conversation', { key: 'neo/s1', before: 3, project: id })).messages.map((m: { id: number }) => m.id)).toEqual([1])
    vi.mocked(deps.http.get).mockClear()
    for (const key of ['trin/s9', 'neo/sub', 's1']) expect((await call('read_project_conversation', { key, project: id })).error, key).toBe('That is not in the project "Bakery".')
    expect(vi.mocked(deps.http.get).mock.calls.filter(([path]) => String(path).endsWith('/messages'))).toEqual([])
    const bad: [object, RegExp][] = [
      [{}, /key/],
      [{ key: 'neo/s1', before: 'x' }, /before must be/],
      [{ key: 'neo/s1', around: 1.5 }, /around must be/],
      [{ key: 'neo/s1', before: 1, around: 1 }, /not both/]
    ]
    for (const [a, e] of bad) expect((await call('read_project_conversation', { project: id, ...a })).error, JSON.stringify(a)).toMatch(e)
  })
})

describe('add_to_project', () => {
  it('adds what is the bot\'s own, and any task', async () => {
    const { call, store, projects } = await setup()
    const { id } = await projects.create({ name: 'A' })
    const add = (kind: string, key?: string) => call('add_to_project', { project_id: id, kind, key, _nisso_session: 's1' })
    for (const [kind, key] of [['session'], ['job', 'j1'], ['app', 'mine'], ['task', 't_3']]) expect(await add(kind, key)).toEqual({ ok: true, project: 'A' })
    expect(store.links(id)).toEqual([{ kind: 'session', key: 'neo/s1' }, { kind: 'job', key: 'neo/j1' }, { kind: 'app', key: 'mine' }, { kind: 'task', key: 'shop/t_3' }])
  })

  it('never another bot\'s conversation, job or app, nor into a project that is not there', async () => {
    const { call, store, projects } = await setup()
    const { id } = await projects.create({ name: 'A' })
    const add = async (a: object) => (await call('add_to_project', { project_id: id, _nisso_session: 's1', ...a })).error
    for (const [kind, key] of [['session', 's9'], ['session', 'trin/s9'], ['job', 'j9'], ['job', 'trin/j9'], ['app', 'hers']]) expect(await add({ kind, key }), key).toMatch(/You have no such/)
    expect(await add({ kind: 'doc', key: 'x' })).toMatch(/kind must be/)
    expect(await add({ kind: 'job' })).toMatch(/Give the id/)
    expect(await add({ kind: 'session', _nisso_session: undefined })).toMatch(/not known which conversation/)
    await projects.update(id, { archived: true })
    for (const project_id of [id, 'p_x']) expect(await add({ kind: 'session', project_id })).toMatch(/no such project/)
    expect(store.links(id)).toEqual([])
  })
})

describe('what is made in the conversation of a project', () => {
  it('doc_write takes a relative path in the project\'s folder, and an absolute one as it is', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'A' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    expect(await call('doc_write', { path: 'notes/x.md', content: 'in', _nisso_session: 's1' })).toEqual({ ok: true, path: join(root, 'a', 'notes', 'x.md') })
    await call('doc_append', { path: 'notes/x.md', text: 'more', _nisso_session: 's1' })
    expect(readFileSync(join(root, 'a', 'notes', 'x.md'), 'utf8')).toBe('in\n\nmore')
    expect((await call('doc_write', { path: join(root, 'y.md'), content: 'out', _nisso_session: 's1' })).path).toBe(join(root, 'y.md'))
    expect((await call('doc_write', { path: '~/docs/z.md', content: 'out', _nisso_session: 's1' })).path).toBe(join(root, 'z.md'))
    expect((await call('doc_write', { path: '../out.md', content: 'x', _nisso_session: 's1' })).error).toMatch(/Invalid/)
    expect(existsSync(join(root, 'out.md'))).toBe(false)
  })

  it('nothing of it for another bot, an archived project, or while the projects are off', async () => {
    const { call, projects, store } = await setup()
    const { id } = await projects.create({ name: 'A' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    const write = async (profile = 'neo') => (await call('doc_write', { path: 'x.md', content: 'x', _nisso_session: 's1' }, profile)).error
    const publish = () => call('publish_app', { path: 'p', title: 'T', _nisso_session: 's1' })
    expect(await write('trin')).toMatch(/Invalid/)
    await projects.setEnabled(false)
    expect(await write()).toMatch(/Invalid/)
    expect((await publish()).slug).toBe('new')
    await projects.setEnabled(true)
    expect(store.linkState({ kind: 'app', key: 'new' })).toBeUndefined()
    await projects.update(id, { archived: true })
    expect(await write()).toMatch(/Invalid/)
  })

  it('a scheduled run and a task\'s worker are in the project that the engine names', async () => {
    const { call, projects, store } = await setup()
    const { id } = await projects.create({ name: 'A' })
    // Their conversation says nothing of it: it has no link, or it is not known at all.
    const run = { _nisso_session: 'local-1f2e', _nisso_project: id }
    expect((await call('doc_write', { path: 'x.md', content: 'x', ...run })).path).toBe(join(root, 'a', 'x.md'))
    expect((await call('doc_append', { path: 'x.md', text: 'y', _nisso_session: '', _nisso_project: id })).path).toBe(join(root, 'a', 'x.md'))
    expect((await call('list_projects', run)).this_conversation).toBe(id)
    await call('publish_app', { path: 'p', title: 'T', ...run })
    expect(store.projectOf({ kind: 'app', key: 'new' })).toBe(id)
  })

  it('that name counts only where the conversation has no project, for an active project, while the projects are on', async () => {
    const { call, projects, store } = await setup()
    const [a, b] = [await projects.create({ name: 'A' }), await projects.create({ name: 'B' })]
    await projects.link({ kind: 'session', key: 'neo/s1' }, a.id)
    const write = (o: object) => call('doc_write', { path: 'x.md', content: 'x', ...o })
    expect((await write({ _nisso_session: 's1', _nisso_project: b.id })).path).toBe(join(root, 'a', 'x.md'))
    for (const p of ['', 'p_none', 5, null, '__proto__']) expect((await write({ _nisso_session: 'run', _nisso_project: p })).error, String(p)).toMatch(/Invalid/)
    await projects.update(b.id, { archived: true })
    expect((await write({ _nisso_session: 'run', _nisso_project: b.id })).error).toMatch(/Invalid/)
    await projects.update(b.id, { archived: false })
    // An archived project of its own is an answer too.
    await projects.update(a.id, { archived: true })
    expect((await write({ _nisso_session: 's1', _nisso_project: b.id })).error).toMatch(/Invalid/)
    await projects.setEnabled(false)
    expect((await write({ _nisso_session: 'run', _nisso_project: b.id })).error).toMatch(/Invalid/)
    expect((await call('publish_app', { path: 'p', title: 'T', _nisso_session: 'run', _nisso_project: b.id })).slug).toBe('new')
    await projects.setEnabled(true)
    expect(store.linkState({ kind: 'app', key: 'new' })).toBeUndefined()
  })

  it('publish_app puts a new app into the project, and a new version nowhere', async () => {
    const { call, projects, store } = await setup()
    const { id } = await projects.create({ name: 'A' })
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    await call('publish_app', { path: 'p', title: 'T', _nisso_session: 's1' })
    expect(store.projectOf({ kind: 'app', key: 'new' })).toBe(id)
    store.link({ kind: 'app', key: 'new' }, null)
    await call('publish_app', { path: 'p', title: 'T', _nisso_session: 's1' })
    expect(store.projectOf({ kind: 'app', key: 'new' })).toBeNull()
  })
})

describe('read_project_job_runs and read_project_task', () => {
  it('read the runs of a project job, and nothing of another job', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'Bakery' })
    await projects.link({ kind: 'job', key: 'neo/j1' }, id)
    expect(await call('read_project_job_runs', { key: 'neo/j1', project: 'bakery' }, 'trin')).toEqual({
      key: 'neo/j1',
      name: 'Oven check',
      runs: [
        { id: 'r1', started: new Date(1_700_000_000_000).toISOString(), ended: new Date(1_700_000_060_000).toISOString(), active: false, status: 'ended', output: 'The oven is at 220.' },
        { id: 'cron_output:r0', started: new Date(1_699_000_000_000).toISOString(), ended: null, active: false, status: 'ended', output: 'Earlier output' }
      ]
    })
    for (const key of ['trin/j9', 'j1', 'neo/j2']) expect((await call('read_project_job_runs', { key, project: id })).error, key).toBe('That is not in the project "Bakery".')
    expect((await call('read_project_job_runs', { project: id })).error).toMatch(/key/)
    expect((await call('read_project_job_runs', { key: 'neo/j1' })).error).toBe('Name the project (project): an id or name from list_projects.')
  })

  it('read a project task with its latest 20 comments, and no other task', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'Bakery' })
    await projects.link({ kind: 'task', key: 'main/t_1' }, id)
    const r = await call('read_project_task', { key: 'main/t_1', project: id })
    expect(r).toMatchObject({ key: 'main/t_1', title: 'Title of t_1', body: 'Body of main/t_1', column: 'todo', assignee: 'neo' })
    expect(r.comments).toHaveLength(20)
    expect(r.comments[0]).toEqual({ author: 'neo', at: new Date(1_700_000_003_000).toISOString(), text: 'comment 3' })
    for (const key of ['main/t_2', 'shop/t_1', 't_1']) expect((await call('read_project_task', { key, project: id })).error, key).toBe('That is not in the project "Bakery".')
    expect((await call('read_project_task', { project: id })).error).toMatch(/key/)
  })

  it('check each key on its own, never with the whole project page, and refuse what was moved out', async () => {
    const { call, projects } = await setup()
    const { id } = await projects.create({ name: 'Bakery', board: 'shop' })
    const other = (await projects.create({ name: 'Other' })).id
    await projects.link({ kind: 'session', key: 'neo/s1' }, id)
    await projects.link({ kind: 'job', key: 'neo/j1' }, id)
    await projects.link({ kind: 'task', key: 'shop/t_3' }, other)
    const items = vi.spyOn(projects, 'items')
    expect((await call('read_project_conversation', { key: 'neo/s1', project: id })).key).toBe('neo/s1')
    expect((await call('read_project_job_runs', { key: 'neo/j1', project: id })).key).toBe('neo/j1')
    expect((await call('read_project_task', { key: 'shop/t_2', project: id })).key).toBe('shop/t_2')
    expect((await call('search_project_conversations', { query: 'bread', project: id })).hits).toHaveLength(1)
    // The board's task that was put into another project, and the conversation and job moved there.
    await projects.link({ kind: 'session', key: 'neo/s1' }, other)
    await projects.link({ kind: 'job', key: 'neo/j1' }, other)
    const notIn = 'That is not in the project "Bakery".'
    expect((await call('read_project_task', { key: 'shop/t_3', project: id })).error).toBe(notIn)
    expect((await call('read_project_conversation', { key: 'neo/s1', project: id })).error).toBe(notIn)
    expect((await call('read_project_job_runs', { key: 'neo/j1', project: id })).error).toBe(notIn)
    expect((await call('read_project_task', { key: 'shop/t_3', project: other })).key).toBe('shop/t_3')
    expect(items).not.toHaveBeenCalled()
  })

  it('are not there for a guest', async () => {
    const { tools } = await setup()
    const names = (await tools(GUEST)).map((t) => t.name)
    expect(names).not.toContain('read_project_job_runs')
    expect(names).not.toContain('read_project_task')
  })
})
