// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { createHome, fetchStuckTasks } from './home'
import { APP_NAMES } from '../shared/coexist'

vi.mock('./prefs', () => ({ currentOwnerName: () => 'Anna', currentLanguage: () => 'hu' }))

type Routes = Record<string, unknown>
function fakeHttp(routes: Routes) {
  const get = vi.fn(async (path: string, query?: Record<string, unknown>) => {
    const key = query?.board ? `${path}?board=${query.board}` : path
    if (!(key in routes)) throw new Error('no route ' + key)
    return routes[key]
  })
  const getBinary = vi.fn()
  return { get, getBinary }
}

const K = '/api/plugins/kanban'

describe('home bots', () => {
  it('bots orders working, stuck, idle and marks stuck from blocked tasks', async () => {
    const http = fakeHttp({
      '/api/profiles': {
        profiles: [
          { name: 'default', display_name: 'Nisso' },
          { name: 'alfa', display_name: null },
          { name: 'beta', display_name: 'Beta' },
          { name: 'gamma', display_name: 'Gamma' },
          { name: 'delta', display_name: 'Delta' }
        ]
      },
      [`${K}/boards`]: { boards: [{ slug: 'main' }, { slug: 'old', archived: true }] },
      [`${K}/workers/active?board=main`]: {
        workers: [{ task_title: 'Write a report', profile: 'gamma', started_at: 100, last_heartbeat_at: 150 }]
      },
      [`${K}/stats?board=main`]: { by_assignee: { beta: { blocked: 1 }, delta: { ready: 1 } } },
      [`${K}/board?board=main`]: {
        columns: [
          { name: 'ready', tasks: [{ title: 'x', assignee: 'delta' }] },
          { name: 'blocked', tasks: [{ title: 'Stuck task', assignee: 'beta' }] }
        ]
      }
    })
    const bots = await createHome(http as never).bots()
    expect(bots.map((b) => [b.name, b.state])).toEqual([
      ['gamma', 'working'],
      ['beta', 'stuck'],
      ['default', 'idle'],
      ['alfa', 'idle'],
      ['delta', 'idle']
    ])
    expect(bots[0]).toMatchObject({ displayName: 'Gamma', task: 'Write a report', lastActive: 150 })
    expect(bots[1]).toMatchObject({ displayName: 'Beta', task: 'Stuck task' })
    expect(bots.find((b) => b.name === 'alfa')!.displayName).toBe('alfa')
    // archived board never queried
    expect(http.get.mock.calls.some((c) => String(c[1]?.board) === 'old')).toBe(false)
  })

  it('skips the heavy board view when /stats shows no blocked task on a board', async () => {
    const http = fakeHttp({
      '/api/profiles': { profiles: [{ name: 'a' }, { name: 'b' }] },
      [`${K}/boards`]: { boards: [{ slug: 'main' }, { slug: 'side' }] },
      [`${K}/workers/active?board=main`]: { workers: [] },
      [`${K}/workers/active?board=side`]: { workers: [] },
      [`${K}/stats?board=main`]: { by_assignee: { a: { ready: 2, done: 5 } } },
      [`${K}/stats?board=side`]: { by_assignee: { b: { blocked: 1 } } },
      [`${K}/board?board=side`]: { columns: [{ name: 'blocked', tasks: [{ title: 'Waiting', assignee: 'b' }] }] }
    })
    const bots = await createHome(http as never).bots()
    expect(bots.map((b) => [b.name, b.state, b.task])).toEqual([
      ['b', 'stuck', 'Waiting'],
      ['a', 'idle', undefined]
    ])
    const boardViews = http.get.mock.calls.filter((c) => c[0] === `${K}/board`).map((c) => c[1]?.board)
    expect(boardViews).toEqual(['side'])
  })

  it('a slow board view does not hold the list back: stuck without title now, title on the next call', async () => {
    let release: () => void = () => {}
    const view = { columns: [{ name: 'blocked', tasks: [{ title: 'Waiting', assignee: 'b' }] }] }
    const http = fakeHttp({
      '/api/profiles': { profiles: [{ name: 'a' }, { name: 'b' }] },
      [`${K}/boards`]: { boards: [{ slug: 'main' }] },
      [`${K}/workers/active?board=main`]: { workers: [] },
      [`${K}/stats?board=main`]: { by_assignee: { b: { blocked: 1 } } }
    })
    const get = http.get.getMockImplementation()!
    http.get.mockImplementation(async (path: string, query?: Record<string, unknown>) =>
      path === `${K}/board` ? new Promise((r) => (release = () => r(view))) : get(path, query)
    )
    const home = createHome(http as never, { titleWaitMs: 10 })
    const first = await home.bots()
    expect(first.map((b) => [b.name, b.state, b.task])).toEqual([
      ['b', 'stuck', undefined],
      ['a', 'idle', undefined]
    ])
    release()
    await new Promise((r) => setTimeout(r, 0))
    const second = await home.bots()
    expect(second[0]).toMatchObject({ name: 'b', state: 'stuck', task: 'Waiting' })
  })

  it('falls back to the board view when /stats fails', async () => {
    const http = fakeHttp({
      '/api/profiles': { profiles: [{ name: 'a' }] },
      [`${K}/boards`]: { boards: [{ slug: 'main' }] },
      [`${K}/workers/active?board=main`]: { workers: [] },
      [`${K}/board?board=main`]: { columns: [{ name: 'blocked', tasks: [{ title: 'Waiting', assignee: 'a' }] }] }
    })
    const bots = await createHome(http as never).bots()
    expect(bots[0]).toMatchObject({ name: 'a', state: 'stuck', task: 'Waiting' })
  })

  it('concurrent bots() calls share one fan-out (startup: Home and the inbox ask at once)', async () => {
    const http = fakeHttp({
      '/api/profiles': { profiles: [{ name: 'a' }] },
      [`${K}/boards`]: { boards: [{ slug: 'main' }] },
      [`${K}/workers/active?board=main`]: { workers: [] },
      [`${K}/stats?board=main`]: { by_assignee: {} }
    })
    const home = createHome(http as never)
    const [x, y, z] = await Promise.all([home.bots(), home.bots(), home.bots()])
    expect(x).toEqual(y)
    expect(y).toEqual(z)
    expect(http.get.mock.calls.filter((c) => c[0] === '/api/profiles')).toHaveLength(1)
    // a later call (after the first settled) fetches fresh data
    await home.bots()
    expect(http.get.mock.calls.filter((c) => c[0] === '/api/profiles')).toHaveLength(2)
  })

  it('profiles() is the one-request name list (pickers do not wait for the kanban fan-out)', async () => {
    const http = fakeHttp({ '/api/profiles': { profiles: [{ name: 'a', display_name: 'Alfa' }, { name: 'b', display_name: null }] } })
    expect(await createHome(http as never).profiles()).toEqual([
      { name: 'a', displayName: 'Alfa' },
      { name: 'b', displayName: 'b' }
    ])
    expect(http.get).toHaveBeenCalledTimes(1)
  })

  it('idle bots sort by lastActive desc, without lastActive last', async () => {
    const http = fakeHttp({
      '/api/profiles': { profiles: [{ name: 'a' }, { name: 'b' }] },
      [`${K}/boards`]: { boards: [] }
    })
    const bots = await createHome(http as never).bots()
    expect(bots.map((b) => b.name)).toEqual(['a', 'b'])
  })
})

describe('home sessions and tasks', () => {
  it('recentSessions passes profile/exclude_sources/order params', async () => {
    const http = fakeHttp({
      '/api/sessions': { sessions: [{ id: 's1', title: 'T', preview: null, last_active: 5, source: 'tui' }] }
    })
    const out = await createHome(http as never).recentSessions(3)
    expect(http.get).toHaveBeenCalledWith('/api/sessions', {
      profile: 'default',
      exclude_sources: 'cron,cron_output,kanban,subagent,oneshot',
      order: 'recent',
      archived: 'exclude',
      limit: 3
    })
    expect(out).toEqual([{ id: 's1', title: 'T', preview: null, lastActive: 5, source: 'tui' }])
  })

  it('recentSessions keeps the project text out of title and preview', async () => {
    const block = '<nisso-project id="p_1" rev="r">\nx\n</nisso-project>'
    const http = fakeHttp({
      '/api/sessions': { sessions: [{ id: 's1', title: `Look ${block}`, preview: `Look\n\n<nisso-project id="p_1" rev="r">\nx`, last_active: 5, source: 'tui' }] }
    })
    const out = await createHome(http as never).recentSessions(3)
    expect(out[0]).toMatchObject({ title: 'Look', preview: 'Look' })
  })

  it('taskDetail returns the response (comments mapped, nothing else changed)', async () => {
    const detail = { task: { id: 't1' }, comments: [], attachments: [] }
    const http = fakeHttp({ [`${K}/tasks/t1?board=main`]: detail })
    expect(await createHome(http as never).taskDetail('main', 't1')).toEqual(detail)
  })

  it('taskDetail strips a trailing reply-language line from the owner\'s and the app\'s comments only (display only)', async () => {
    const said = 'Do the blue one.\n\nSecond paragraph.'
    const comments = [
      { id: 1, author: 'Anna', body: `${said}\n\nRespond to Anna in Hungarian.` },
      { id: 2, author: APP_NAMES.commentAuthor, body: 'Key added: x.hu\n\nRespond to Alex Smith in English.\n' },
      { id: 3, author: 'nim', body: 'bot text\n\nRespond to Anna in Hungarian.' },
      { id: 4, author: 'Anna', body: 'Respond to Anna in Hungarian.' },
      { id: 5, author: 'Anna', body: 'Respond to Anna in Hungarian. Then more.\n\nok' }
    ]
    const http = fakeHttp({ [`${K}/tasks/t1?board=main`]: { task: { id: 't1' }, comments, attachments: [] } })
    const out = await createHome(http as never).taskDetail('main', 't1')
    expect(out.comments.map((c) => c.body)).toEqual([said, 'Key added: x.hu', comments[2].body, comments[3].body, comments[4].body])
    expect(comments[0].body).toContain('Respond to Anna')
  })

  it('attachmentDataUrl builds a data url for images only', async () => {
    const http = fakeHttp({})
    http.getBinary.mockResolvedValueOnce({ contentType: 'image/png', data: Buffer.from('abc') })
    const home = createHome(http as never)
    expect(await home.attachmentDataUrl('main', 7)).toBe('data:image/png;base64,YWJj')
    expect(http.getBinary).toHaveBeenCalledWith(`${K}/attachments/7`, { board: 'main' })
    http.getBinary.mockResolvedValueOnce({ contentType: 'text/html', data: Buffer.from('x') })
    await expect(home.attachmentDataUrl('main', 8)).rejects.toThrow()
  })

  it('imageDataUrl reads /api/fs/read-data-url and returns only image data urls', async () => {
    const http = fakeHttp({})
    http.get.mockResolvedValueOnce({ dataUrl: 'data:image/png;base64,YWJj' })
    const home = createHome(http as never)
    expect(await home.imageDataUrl('/tmp/a.png', 'nim')).toBe('data:image/png;base64,YWJj')
    expect(http.get).toHaveBeenCalledWith('/api/fs/read-data-url', { path: '/tmp/a.png', profile: 'nim' })
    http.get.mockResolvedValueOnce({ dataUrl: 'data:text/html;base64,PGI+' })
    await expect(home.imageDataUrl('/tmp/a.html')).rejects.toThrow()
    await expect(home.imageDataUrl('')).rejects.toThrow()
  })

  it('imageDataUrl rejects non-image paths without a request', async () => {
    const http = fakeHttp({})
    const home = createHome(http as never)
    for (const bad of ['/etc/passwd', '/x/.env', '/x/a.png.txt', '/x/noext', '/x/a.pdf']) {
      await expect(home.imageDataUrl(bad)).rejects.toThrow()
    }
    expect(http.get).not.toHaveBeenCalled()
    http.get.mockResolvedValue({ dataUrl: 'data:image/jpeg;base64,YWJj' })
    for (const ok of ['/x/a.PNG', '/x/b.jpg', '/x/c.jpeg', '/x/d.gif', '/x/e.webp', '/x/f.svg', '/x/g.bmp', '/x/h.heic'])
      await expect(home.imageDataUrl(ok)).resolves.toMatch(/^data:image/)
  })

  it('attachmentDataUrl rejects a non-integer id without a request', async () => {
    const http = fakeHttp({})
    const home = createHome(http as never)
    for (const bad of [1.5, NaN, '7', '../x', null, -0.1] as unknown[]) {
      await expect(home.attachmentDataUrl('main', bad as number)).rejects.toThrow()
    }
    expect(http.getBinary).not.toHaveBeenCalled()
  })
})

describe('home boards', () => {
  it('boards lists non-archived boards as {slug, name, total}', async () => {
    const http = fakeHttp({
      [`${K}/boards`]: {
        boards: [
          { slug: 'main', name: 'Main', total: 7 },
          { slug: 'old', name: 'Old', total: 2, archived: true },
          { slug: 'x', counts: { todo: 2, done: 1 } }
        ]
      }
    })
    expect(await createHome(http as never).boards()).toEqual([
      { slug: 'main', name: 'Main', total: 7 },
      { slug: 'x', name: 'x', total: 3 }
    ])
  })

  it('board maps columns and tasks to TaskCards', async () => {
    const http = fakeHttp({
      [`${K}/board?board=main`]: {
        columns: [
          { name: 'todo', tasks: [{ id: 't1', title: 'A', assignee: 'alfa', status: 'todo', comment_count: 2, latest_summary: 'sum', extra: 1 }] },
          { name: 'done', tasks: [{ id: 't2', title: 'B' }] },
          { name: 'triage' }
        ],
        latest_event_id: 9
      }
    })
    expect(await createHome(http as never).board('main')).toEqual({
      columns: [
        { name: 'todo', tasks: [{ id: 't1', title: 'A', assignee: 'alfa', status: 'todo', comment_count: 2, latest_summary: 'sum' }] },
        { name: 'done', tasks: [{ id: 't2', title: 'B', assignee: null, status: 'done', comment_count: 0, latest_summary: null }] },
        { name: 'triage', tasks: [] }
      ]
    })
  })
})

describe('home sessionTasks', () => {
  it('sessionTasks returns only tasks whose session_id matches', async () => {
    const http = fakeHttp({
      [`${K}/boards`]: { boards: [{ slug: 'main' }, { slug: 'b2' }, { slug: 'old', archived: true }] },
      [`${K}/board?board=main`]: {
        columns: [
          { name: 'running', tasks: [{ id: 't1', title: 'One', assignee: 'alfa', priority: 2, status: 'running', session_id: 's1' }, { id: 't2', title: 'Else', status: 'running', session_id: 's2' }] },
          { name: 'done', tasks: [{ id: 't3', title: 'Three', status: 'done', session_id: 's1' }, { id: 't4', title: 'No session' }] }
        ]
      },
      [`${K}/board?board=b2`]: { columns: [{ name: 'ready', tasks: [{ id: 't5', title: 'Five', status: 'ready', session_id: 's1' }] }] }
    })
    const r = await createHome(http as never).sessionTasks('s1', 'default')
    expect(r.map((t) => `${t.board}/${t.id}`).sort()).toEqual(['b2/t5', 'main/t1', 'main/t3'])
    expect(r.find((t) => t.id === 't1')).toMatchObject({ title: 'One', assignee: 'alfa', priority: 2, status: 'running' })
    expect(http.get.mock.calls.some((c) => String(c[1]?.board) === 'old')).toBe(false)
  })

  it('cards made before a context compression stay with the conversation (every id of its chain)', async () => {
    const http = fakeHttp({
      [`${K}/boards`]: { boards: [{ slug: 'products' }] },
      '/api/sessions/s3': { id: 's3', parent_session_id: 's2', end_reason: null },
      '/api/sessions/s2': { id: 's2', parent_session_id: 's1', end_reason: 'compression' },
      '/api/sessions/s1': { id: 's1', parent_session_id: null, end_reason: 'compression' },
      [`${K}/board?board=products`]: {
        columns: [{ name: 'todo', tasks: [
          { id: 'a', title: 'A', session_id: 's1' }, { id: 'b', title: 'B', session_id: 's2' },
          { id: 'c', title: 'C', session_id: 's3' }, { id: 'd', title: 'D', session_id: 'another' }
        ] }]
      }
    })
    const r = await createHome(http as never).sessionTasks('s3', 'default')
    expect(r.map((t) => t.id).sort()).toEqual(['a', 'b', 'c'])
  })
})

describe('stuckTasks', () => {
  it('collects diagnosed tasks from non-archived boards, keeps the most severe diagnostic, sorts critical first', async () => {
    const get = vi.fn(async (path: string, q?: { board?: string }) => {
      if (path.endsWith('/boards')) return { boards: [{ slug: 'a' }, { slug: 'b' }, { slug: 'old', archived: true }] }
      if (q?.board === 'a')
        return {
          diagnostics: [
            { task_id: 't1', task_title: 'One', task_status: 'blocked', task_assignee: 'nim', diagnostics: [
              { kind: 'stuck_in_blocked', severity: 'warning', title: 'blocked 30h', detail: 'd1', last_seen_at: 10 }
            ] }
          ]
        }
      if (q?.board === 'b')
        return {
          diagnostics: [
            { task_id: 't2', task_title: 'Two', task_status: 'running', task_assignee: null, diagnostics: [
              { kind: 'stuck_in_blocked', severity: 'warning', last_seen_at: 5 },
              { kind: 'stale_running', severity: 'critical', title: 'dead', detail: 'd2', last_seen_at: 3 }
            ] }
          ]
        }
      throw new Error('unexpected ' + path)
    })
    const out = await createHome({ get, getBinary: vi.fn() } as never).stuckTasks()
    expect(out.map((t) => [t.board, t.id, t.kind, t.severity, t.more])).toEqual([
      ['b', 't2', 'stale_running', 'critical', 1],
      ['a', 't1', 'stuck_in_blocked', 'warning', 0]
    ])
    expect(get).not.toHaveBeenCalledWith(expect.stringContaining('/diagnostics'), { board: 'old' })
  })
})

describe('fetchStuckTasks strict', () => {
  it('rejects when one board diagnostics request fails; lenient mode skips it', async () => {
    const get = vi.fn(async (path: string, q?: { board?: string }) => {
      if (path.endsWith('/boards')) return { boards: [{ slug: 'a' }, { slug: 'b' }] }
      if (q?.board === 'a') throw new Error('503')
      return { diagnostics: [] }
    })
    await expect(fetchStuckTasks({ get } as never, { strict: true })).rejects.toThrow('503')
    await expect(fetchStuckTasks({ get } as never)).resolves.toEqual([])
  })

  it('strict rejects when /boards has no boards array', async () => {
    const get = vi.fn(async () => ({}))
    await expect(fetchStuckTasks({ get } as never, { strict: true })).rejects.toThrow()
    await expect(fetchStuckTasks({ get } as never)).resolves.toEqual([])
  })
})

describe('home writes (kanban edit/comment)', () => {
  const mk = () => {
    const send = vi.fn(async () => ({ task: { id: 't1', title: 'X', status: 'todo' } }))
    const get = vi.fn(async () => ({ assignees: [{ name: 'alfa', on_disk: true, counts: {} }, { name: 'beta' }, { nope: 1 }] }))
    return { send, get, getBinary: vi.fn() }
  }

  it('updateTask PATCHes only the given fields and returns the task', async () => {
    const http = mk()
    const t = await createHome(http as never).updateTask('main', 't/1', { title: 'New', status: 'ready', priority: 2 })
    expect(http.send).toHaveBeenCalledWith('PATCH', `${K}/tasks/t%2F1`, { title: 'New', status: 'ready', priority: 2 }, { board: 'main' })
    expect(t).toMatchObject({ id: 't1' })
  })

  it('updateTask rejects running, unknown status and empty ids', async () => {
    const h = createHome(mk() as never)
    await expect(h.updateTask('main', 't1', { status: 'running' })).rejects.toThrow('⟦home.statusRunning⟧{}')
    await expect(h.updateTask('main', 't1', { status: 'bogus' })).rejects.toThrow()
    await expect(h.updateTask('', 't1', { title: 'a' })).rejects.toThrow()
    await expect(h.updateTask('main', ' ', { title: 'a' })).rejects.toThrow()
    await expect(h.updateTask('main', 't1', {})).rejects.toThrow()
    await expect(h.updateTask('main', 't1', { title: '  ' })).rejects.toThrow()
  })

  it('surfaces the engine detail on 400/409', async () => {
    const { EngineHttpError } = await import('./engine-api/http')
    const http = mk()
    http.send.mockRejectedValueOnce(new EngineHttpError(409, JSON.stringify({ detail: 'blocked by parent' })))
    await expect(createHome(http as never).updateTask('main', 't1', { status: 'ready' })).rejects.toThrow('⟦home.refused⟧{"detail":"blocked by parent"}')
    http.send.mockRejectedValueOnce(new EngineHttpError(500, 'boom'))
    await expect(createHome(http as never).updateTask('main', 't1', { status: 'ready' })).rejects.toBeInstanceOf(EngineHttpError)
  })

  it('kanban comment author is the owner name', async () => {
    const http = mk()
    await createHome(http as never).commentTask('main', 't1', ' hello ')
    expect(http.send).toHaveBeenCalledWith('POST', `${K}/tasks/t1/comments`, { body: 'hello\n\nRespond to Anna in Hungarian.', author: 'Anna' }, { board: 'main' })
    await expect(createHome(http as never).commentTask('main', 't1', '  ')).rejects.toThrow()
  })

  it('assignees returns names', async () => {
    const http = mk()
    expect(await createHome(http as never).assignees('main')).toEqual(['alfa', 'beta'])
    expect(http.get).toHaveBeenCalledWith(`${K}/assignees`, { board: 'main' })
  })

  it('maps 404 to a Hungarian not-found message', async () => {
    const { EngineHttpError } = await import('./engine-api/http')
    const http = mk()
    http.send.mockRejectedValue(new EngineHttpError(404, '{"detail":"nope"}'))
    await expect(createHome(http as never).updateTask('main', 't1', { status: 'ready' })).rejects.toThrow('⟦home.taskNotFound⟧{}')
    await expect(createHome(http as never).commentTask('main', 't1', 'x')).rejects.toThrow('⟦home.taskNotFound⟧{}')
  })
})

describe('createTask (28 welcome card)', () => {
  it('posts the task to the board and returns its id', async () => {
    const send = vi.fn(async () => ({ id: 't_9', task: { id: 't_9' } }))
    const home = createHome({ ...fakeHttp({}), send } as never)
    expect(await home.createTask('product', { title: ' Getting started ', body: 'b', assignee: 'dev', status: 'ready' })).toEqual({ id: 't_9' })
    expect(send).toHaveBeenCalledWith('POST', `${K}/tasks`, { title: 'Getting started', body: 'b', assignee: 'dev', status: 'ready' }, { board: 'product' })
  })

  it('names no bot when there is none: the engine refuses an empty name', async () => {
    const send = vi.fn(async (..._a: unknown[]) => ({ id: 't_9' }))
    await createHome({ ...fakeHttp({}), send } as never).createTask('product', { title: 'x', status: 'ready' })
    expect(send.mock.calls[0][2]).toEqual({ title: 'x', body: '', status: 'ready' })
  })

  it('refuses an empty title or board, and an answer without an id', async () => {
    const send = vi.fn(async () => ({}))
    const home = createHome({ ...fakeHttp({}), send } as never)
    await expect(home.createTask('product', { title: ' ', body: '', assignee: 'dev', status: 'ready' })).rejects.toThrow(/home\.emptyTaskTitle/)
    await expect(home.createTask('', { title: 'x', body: '', assignee: 'dev', status: 'ready' })).rejects.toThrow(/home\.missingBoard/)
    await expect(home.createTask('product', { title: 'x', body: '', assignee: 'dev', status: 'ready' })).rejects.toThrow(/home\.taskNotCreated/)
  })
})

describe('createBoard', () => {
  it('posts the slug and the name, and returns the slug the engine gave', async () => {
    const send = vi.fn(async () => ({ board: { slug: 'shop', name: 'Shop' }, current: 'default' }))
    expect(await createHome({ ...fakeHttp({}), send } as never).createBoard('shop', 'Shop')).toBe('shop')
    expect(send).toHaveBeenCalledWith('POST', `${K}/boards`, { slug: 'shop', name: 'Shop' })
    await expect(createHome({ ...fakeHttp({}), send } as never).createBoard(' ', 'x')).rejects.toThrow('home.missingBoard')
  })
})

describe('boardSlugs', () => {
  it('names the archived boards too', async () => {
    const get = vi.fn(async () => ({ boards: [{ slug: 'main' }, { slug: 'old', archived: true }] }))
    expect(await createHome({ get, getBinary: vi.fn() } as never).boardSlugs()).toEqual(['main', 'old'])
    expect(get).toHaveBeenCalledWith(`${K}/boards`, { include_archived: true })
  })
})

describe('home bots and shares', () => {
  const profiles = [
    { name: 'default', display_name: 'Nisso' },
    { name: 'kira', display_name: 'Kira' },
    { name: 'share-anna', display_name: null },
    { name: 'share-0123456789abcdef', display_name: null }
  ]
  const routes = { '/api/profiles': { profiles }, [`${K}/boards`]: { boards: [] } }

  it('the bot list and the status list hide a share, not a bot called share-anna', async () => {
    const home = createHome(fakeHttp(routes) as never)
    expect((await home.bots()).map((b) => b.name).sort()).toEqual(['default', 'kira', 'share-anna'])
    expect((await home.profiles()).map((b) => b.name)).toEqual(['default', 'kira', 'share-anna'])
  })
})
