// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import WebSocket from 'ws'
import { startMock } from './server.mjs'

let mock
const auth = { Authorization: 'Bearer test' }
const get = (p) => fetch(`${mock.url}${p}`, { headers: auth }).then((r) => r.json())
const post = (p, body, method = 'POST') =>
  fetch(`${mock.url}${p}`, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
const ticket = async () => (await (await post('/api/auth/ws-ticket')).json()).ticket

beforeAll(async () => {
  mock = await startMock({ port: 0, chatStepMs: 1, deleteDelayMs: 0 })
})
afterAll(() => mock.close())

describe('mock engine', () => {
  it('serves health, boards and streams a chat reply', async () => {
    expect((await (await fetch(`${mock.url}/api/health`)).json()).status).toBe('ok')
    expect((await fetch(`${mock.url}/api/profiles`)).status).toBe(401)
    const { boards } = await get('/api/plugins/kanban/boards')
    expect(boards.map((b) => b.slug)).toEqual(['product', 'clients'])
    const { profiles } = await get('/api/profiles')
    expect(profiles.find((p) => p.name === 'default').display_name).toBe('Nisso')

    const ws = new WebSocket(`${mock.url.replace('http', 'ws')}/api/ws?ticket=${await ticket()}`)
    const frames = []
    const waiters = []
    ws.on('message', (d) => {
      const f = JSON.parse(d.toString())
      frames.push(f)
      waiters.splice(0).forEach((w) => w())
    })
    const until = async (pred) => {
      while (!frames.some(pred)) await new Promise((r) => waiters.push(r))
    }
    await until((f) => f.params?.type === 'gateway.ready')
    expect(frames[0].params.payload.session_authority).toBeUndefined()
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'client.capabilities', params: { server_requests: true } }))
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session.create', params: { profile: 'default' } }))
    await until((f) => f.id === 2)
    const rid = frames.find((f) => f.id === 2).result.session_id
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'prompt.submit', params: { session_id: rid, text: 'Hello' } }))
    await until((f) => f.params?.type === 'message.complete')
    const types = frames.filter((f) => f.method === 'event').map((f) => f.params.type)
    expect(types.indexOf('message.start')).toBeLessThan(types.indexOf('message.delta'))
    expect(types.filter((t) => t === 'message.delta').length).toBeGreaterThan(2)
    expect(types).toContain('tool.start')
    expect(types).toContain('tool.complete')
    ws.close()
  })

  it('session REST used by the chat service: pagination.returned, sources filters, search, 404', async () => {
    const id = '20261124_090112_a1b2c3'
    const page = await get(`/api/sessions/${id}/messages?profile=default&order=latest&limit=4&include_compacted=false`)
    expect(page.pagination).toMatchObject({ returned: 4, total: 6, offset: 0, limit: 4 })
    expect(page.messages.map((m) => m.id)).toEqual([3, 4, 5, 6])
    const rest = await get(`/api/sessions/${id}/messages?order=latest&limit=4&offset=4`)
    expect(rest.pagination.returned).toBe(2)
    expect(rest.messages.map((m) => m.id)).toEqual([1, 2])
    const runs = await get('/api/sessions?profile=nim&order=recent&sources=kanban,cron,subagent')
    expect(runs.sessions.map((x) => x.source).sort()).toEqual(['cron', 'kanban', 'kanban', 'kanban', 'subagent'])
    const convs = await get('/api/sessions?profile=default&order=recent&exclude_sources=cron,cron_output,kanban,subagent,oneshot')
    expect(convs.sessions.every((x) => !['cron', 'kanban'].includes(x.source))).toBe(true)
    const found = await get('/api/sessions/search?q=report&profile=default&limit=50')
    expect(found.results.find((r) => r.session_id === id)).toMatchObject({ title: 'Summary of the weekly report' })
    expect((await get('/api/sessions/search?q=flex&profile=default')).results).toEqual([])
    expect((await get('/api/sessions/search?q=flex&profile=nim')).results).toHaveLength(1)
    expect((await fetch(`${mock.url}/api/sessions/no-such?profile=default`, { headers: auth })).status).toBe(404)
  })

  it('the report session ends with a local file link, a localhost url and a long html block (chat artifacts)', async () => {
    const rows = (await get('/api/sessions/20261124_090112_a1b2c3/messages?profile=default')).messages
    const last = rows[rows.length - 1].content
    expect(last).toContain('](/Users/mock/Documents/Nisso/weekly-plan.md)')
    expect(last).toContain('http://localhost:5173/')
    const html = /```html\n([\s\S]*?)\n```/.exec(last)
    expect(html).not.toBeNull()
    expect(html[1].split('\n').length).toBeGreaterThanOrEqual(15)
  })

  it('rejects a reused ws ticket', async () => {
    const t = await ticket()
    const url = `${mock.url.replace('http', 'ws')}/api/ws?ticket=${t}`
    const first = new WebSocket(url)
    await new Promise((r) => first.once('open', r))
    first.close()
    const second = new WebSocket(url)
    const code = await new Promise((r) => second.once('close', r))
    expect(code).toBe(4401)
  })

  it('round 24 bot states: who works, who is stuck, who sleeps, whose items wait', async () => {
    const { profiles } = await get('/api/profiles')
    const asleep = profiles.filter((p) => !p.gateway_running).map((p) => p.name).sort()
    expect(asleep).toEqual(['basil', 'nim', 'sage'])
    const working = []
    const open = {}
    for (const slug of ['product', 'clients']) {
      working.push(...(await get(`/api/plugins/kanban/workers/active?board=${slug}`)).workers.map((w) => w.profile))
      const { columns } = await get(`/api/plugins/kanban/board?board=${slug}`)
      for (const c of columns.filter((c) => c.name === 'review' || c.name === 'blocked'))
        for (const t of c.tasks) open[t.assignee] = (open[t.assignee] ?? 0) + 1
    }
    expect(working.sort()).toEqual(['abby', 'rowan', 'vesper'])
    expect(open).toEqual({ default: 2, vesper: 1, mira: 1 })
    const basil = await get('/api/messaging/platforms?profile=basil')
    expect(basil.platforms.find((x) => x.id === 'telegram')).toMatchObject({ enabled: true, gateway_running: false })
  })

  it('PATCH done emits completed on the events ws', async () => {
    const ws = new WebSocket(`${mock.url.replace('http', 'ws')}/api/plugins/kanban/events?board=product&ticket=${await ticket()}`)
    await new Promise((r) => ws.once('open', r))
    const got = new Promise((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))))
    const res = await post('/api/plugins/kanban/tasks/t_hk49?board=product', { status: 'done', summary: 'ok' }, 'PATCH')
    expect((await res.json()).task.status).toBe('done')
    const frame = await got
    expect(frame.events[0]).toMatchObject({ task_id: 't_hk49', kind: 'completed' })
    ws.close()
  })

  it('emits review_reopened for review->ready and unblocked for blocked->ready', async () => {
    const seen = []
    const ws = new WebSocket(`${mock.url.replace('http', 'ws')}/api/plugins/kanban/events?board=clients&ticket=${await ticket()}`)
    await new Promise((r) => ws.once('open', r))
    ws.on('message', (d) => seen.push(...JSON.parse(d.toString()).events.map((e) => e.kind)))
    await post('/api/plugins/kanban/tasks/t_mon1?board=clients', { status: 'ready' }, 'PATCH')
    await post('/api/plugins/kanban/tasks/t_fb1/comments?board=clients', { body: 'x', author: 'nisso' })
    await post('/api/plugins/kanban/tasks/t_fb1?board=clients', { status: 'ready' }, 'PATCH')
    await new Promise((r) => setTimeout(r, 100))
    expect(seen).toEqual(['review_reopened', 'commented', 'unblocked'])
    ws.close()
  })

  it('native login redirect and token exchange', async () => {
    const r = await fetch(`${mock.url}/auth/native/authorize?redirect_uri=http://127.0.0.1:1/callback&state=s1`, { redirect: 'manual' })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe('http://127.0.0.1:1/callback?code=mock&state=s1')
    const t = await (await post('/auth/native/token', { code: 'mock', code_verifier: 'v' })).json()
    expect(t.expires_at).toBeGreaterThan(Date.now() / 1000 + 11 * 3600)
  })

  describe('engine admin (admin) endpoints, shaped like the real routers', () => {
    const send = (p, method, body) => post(p, body, method)

    it('skills: bare-array list, content, toggle and content save', async () => {
      const skills = await get('/api/skills?profile=default')
      expect(Array.isArray(skills)).toBe(true)
      const s = skills[0]
      expect(Object.keys(s).sort()).toEqual(['category', 'description', 'enabled', 'locked', 'name', 'provenance', 'usage'])
      const c = await get(`/api/skills/content?name=${encodeURIComponent(s.name)}&profile=default`)
      expect(c).toMatchObject({ name: s.name, path: expect.stringContaining('SKILL.md') })
      expect(c.content.length).toBeGreaterThan(10)
      expect((await (await send('/api/skills/toggle?profile=default', 'PUT', { name: s.name, enabled: false })).json())).toEqual({ ok: true, name: s.name, enabled: false })
      expect((await get('/api/skills?profile=default')).find((x) => x.name === s.name).enabled).toBe(false)
      const bad = await send('/api/skills/content?profile=default', 'PUT', { name: s.name, content: '# New' })
      expect(bad.status).toBe(400)
      expect((await bad.json()).detail).toMatch(/frontmatter/i)
      const okMd = `---\nname: ${s.name}\ndescription: x\n---\n\n# New\n`
      expect((await send('/api/skills/content?profile=default', 'PUT', { name: s.name, content: okMd })).status).toBe(200)
      expect((await get(`/api/skills/content?name=${encodeURIComponent(s.name)}`)).content).toBe(okMd)
      expect((await send('/api/skills/content', 'PUT', { name: 'no-such', content: 'x' })).status).toBe(404)
      expect((await fetch(`${mock.url}/api/skills/content?name=no-such`, { headers: auth })).status).toBe(404)
    })

    it('mcp: servers list with a plugin server whose toggle is 409', async () => {
      const { servers } = await get('/api/mcp/servers?profile=default')
      const plugin = servers.find((x) => x.source === 'plugin')
      const cfg = servers.find((x) => x.source === 'config')
      expect(plugin.plugin).toBeTruthy()
      expect(cfg.plugin).toBeNull()
      expect(Object.keys(cfg).sort()).toEqual(['args', 'auth', 'command', 'enabled', 'env', 'name', 'plugin', 'source', 'tools', 'transport', 'url'])
      // `tools` is the raw config filter dict (or null), never a list, like the real server.
      for (const s of servers) expect(s.tools === null || (typeof s.tools === 'object' && !Array.isArray(s.tools))).toBe(true)
      expect(servers.some((s) => Array.isArray(s.tools?.include))).toBe(true)
      expect(servers.some((s) => Array.isArray(s.tools?.exclude) && s.tools.include === undefined)).toBe(true)
      const r409 = await send(`/api/mcp/servers/${encodeURIComponent(plugin.name)}/enabled?profile=default`, 'PUT', { enabled: false })
      expect(r409.status).toBe(409)
      expect((await r409.json()).detail).toContain('plugin')
      const ok = await (await send(`/api/mcp/servers/${encodeURIComponent(cfg.name)}/enabled?profile=default`, 'PUT', { enabled: !cfg.enabled })).json()
      expect(ok).toEqual({ ok: true, name: cfg.name, enabled: !cfg.enabled })
      expect((await send('/api/mcp/servers/missing/enabled', 'PUT', { enabled: true })).status).toBe(404)
    })

    it('learning graph: memory nodes, node get/put/delete with index-based ids', async () => {
      const g = await get('/api/learning/graph?profile=default')
      expect(g.nodes.some((n) => n.kind === 'skill')).toBe(true)
      const mem = g.nodes.filter((n) => n.kind === 'memory')
      expect(mem.length).toBeGreaterThanOrEqual(3)
      expect(mem[0].id).toMatch(/^memory:(memory|profile):\d+:[0-9a-f]{12}$/)
      expect(mem[0]).toMatchObject({ memorySource: expect.any(String), pinned: false, category: 'memory' })
      const d = await get(`/api/learning/node?id=${encodeURIComponent(mem[0].id)}&profile=default`)
      expect(d).toMatchObject({ ok: true, kind: 'memory', id: mem[0].id, content: expect.any(String) })
      const put = await (await send('/api/learning/node?profile=default', 'PUT', { id: mem[0].id, content: 'Rewritten memory' })).json()
      expect(put.ok).toBe(true)
      // The fingerprint changed with the content: the old id is stale now.
      expect((await send('/api/learning/node', 'PUT', { id: mem[0].id, content: 'x' })).status).toBe(400)
      const g2 = await get('/api/learning/graph')
      const fresh = g2.nodes.filter((n) => n.kind === 'memory')
      expect(fresh[0].label).toBe('Rewritten memory')
      expect((await send('/api/learning/node?profile=default', 'DELETE', { id: fresh[0].id })).status).toBe(200)
      expect((await get('/api/learning/graph')).nodes.filter((n) => n.kind === 'memory')).toHaveLength(fresh.length - 1)
      // Resolved by fingerprint, like the real server: a later entry's pre-delete id (shifted index) still works.
      const later = fresh[2]
      const d2 = await get(`/api/learning/node?id=${encodeURIComponent(later.id)}`)
      expect(d2).toMatchObject({ ok: true, label: later.label })
      expect((await send('/api/learning/node', 'PUT', { id: later.id, content: 'Updated' })).status).toBe(200)
      expect((await fetch(`${mock.url}/api/learning/node?id=memory:memory:99:abc`, { headers: auth })).status).toBe(404)
    })

    it('model: info, options, set with confirm_required for the expensive model', async () => {
      const info = await get('/api/model/info?profile=default')
      expect(info).toMatchObject({ model: expect.any(String), provider: expect.any(String), effective_context_length: expect.any(Number) })
      const opts = await get('/api/model/options?profile=default')
      expect(opts.providers[0]).toMatchObject({ slug: expect.any(String), name: expect.any(String), is_current: expect.any(Boolean) })
      expect(opts.providers.flatMap((p) => p.models)).toContain('claude-opus-5-5-max')
      const ask = await (await send('/api/model/set?profile=default', 'POST', { scope: 'main', provider: 'anthropic', model: 'claude-opus-5-5-max' })).json()
      expect(ask).toMatchObject({ ok: false, confirm_required: true, confirm_message: expect.any(String) })
      expect((await get('/api/model/info')).model).not.toBe('claude-opus-5-5-max')
      const done = await (await send('/api/model/set', 'POST', { scope: 'main', provider: 'anthropic', model: 'claude-opus-5-5-max', confirm_expensive_model: true })).json()
      expect(done).toMatchObject({ ok: true, scope: 'main', model: 'claude-opus-5-5-max' })
      expect((await get('/api/model/info')).model).toBe('claude-opus-5-5-max')
      const cheap = await (await send('/api/model/set', 'POST', { scope: 'main', provider: 'anthropic', model: 'claude-sonnet-5-5' })).json()
      expect(cheap.ok).toBe(true)
      expect((await send('/api/model/set', 'POST', { scope: 'x', provider: 'a', model: 'b' })).status).toBe(400)
    })

    it('effort: model/set carries reasoning_effort (main ignores it), config write is effort-only, file-upload returns a path', async () => {
      expect((await get('/api/config')).agent.reasoning_effort).toBe('medium')
      expect((await (await send('/api/model/set', 'POST', { scope: 'main', provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning_effort: 'high' })).json()).ok).toBe(true)
      expect((await get('/api/config')).agent.reasoning_effort).toBe('medium')
      expect((await send('/api/config', 'PUT', { config: { agent: { reasoning_effort: 'high' } } })).status).toBe(200)
      expect((await get('/api/config')).agent.reasoning_effort).toBe('high')
      const fd = new FormData()
      fd.append('file', new Blob(['abc']), 'a.txt')
      const up = await (await fetch(`${mock.url}/api/chat/file-upload`, { method: 'POST', headers: auth, body: fd })).json()
      expect(up).toMatchObject({ ok: true, size: expect.any(Number), path: expect.stringContaining('a.txt') })
    })

    it('unknown ?profile= is a 404, like the real profile scope', async () => {
      expect((await fetch(`${mock.url}/api/skills?profile=missing`, { headers: auth })).status).toBe(404)
    })
  })

  describe('chat extras', () => {
    async function chat() {
      const ws = new WebSocket(`${mock.url.replace('http', 'ws')}/api/ws?ticket=${await ticket()}`)
      const frames = []
      const waiters = []
      let n = 10
      ws.on('message', (d) => {
        frames.push(JSON.parse(d.toString()))
        waiters.splice(0).forEach((w) => w())
      })
      const until = async (pred) => {
        while (!frames.some(pred)) await new Promise((r) => waiters.push(r))
        return frames.find(pred)
      }
      const rpc = async (method, params) => {
        const id = ++n
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        return until((f) => f.id === id && f.method === undefined)
      }
      await until((f) => f.params?.type === 'gateway.ready')
      await rpc('client.capabilities', { server_requests: true })
      const { result } = await rpc('session.create', { profile: 'default' })
      const types = () => frames.filter((f) => f.method === 'event').map((f) => f.params.type)
      const done = () => until((f) => f.params?.type === 'message.complete')
      const reply = (srq, result) => ws.send(JSON.stringify({ id: srq.id, result }))
      return { ws, frames, until, rpc, result, types, done, reply, rid: result.session_id }
    }

    it('resuming a seeded session and submitting does not crash', async () => {
      const c = await chat()
      const target = (await get('/api/sessions?profile=default&limit=100')).sessions.find((x) => x.source === 'gui').id
      const before = (await get(`/api/sessions/${target}/messages`)).messages.length
      const res = await c.rpc('session.resume', { session_id: target })
      await c.rpc('prompt.submit', { session_id: res.result.session_id, text: 'Hello' })
      expect((await c.done()).params.payload.status).toBe('complete')
      expect((await get(`/api/sessions/${target}/messages`)).messages.length).toBeGreaterThan(before)
      c.ws.close()
    })

    it('interrupt while an approval is pending cancels it and finishes interrupted', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'please ask for approval' })
      const req = await c.until((f) => f.method === 'approval')
      await c.rpc('session.interrupt', { session_id: c.rid })
      const cancel = await c.until((f) => f.params?.type === 'request.cancel')
      expect(cancel.params.payload).toMatchObject({ id: req.id, method: 'approval', reason: 'interrupted' })
      const ac = await c.until((f) => f.params?.type === 'approval.cancelled')
      expect(ac.params.payload.request_ids).toHaveLength(1)
      // broadcast like session_lifecycle.py: empty params.session_id, the runtime id in the payload
      expect(ac.params.session_id).toBe('')
      expect(ac.params.payload).toMatchObject({ session_id: c.rid, stored_session_id: c.result.stored_session_id, reason: 'interrupted', cancelled_count: 1 })
      expect((await c.done()).params.payload.status).toBe('interrupted')
      // the turn is over: a new prompt is accepted, not 4090
      const r2 = await c.rpc('prompt.submit', { session_id: c.rid, text: 'Hello again' })
      expect(r2.result.status).toBe('streaming')
      await c.until((f) => f.params?.type === 'message.complete' && f.params.payload.status === 'complete')
      c.ws.close()
    })

    it('approval answered with deny completes with a refusal', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'approval' })
      const req = await c.until((f) => f.method === 'approval')
      expect(req.params.choices).toEqual(['once', 'session', 'always', 'deny'])
      c.reply(req, { choice: 'deny' })
      expect((await c.done()).params.payload.text).toContain('you denied')
      c.ws.close()
    })

    it('think sends reasoning deltas then reasoning.available', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'think about it' })
      await c.done()
      const t = c.types()
      expect(t.filter((x) => x === 'reasoning.delta').length).toBeGreaterThan(1)
      expect(t.indexOf('reasoning.available')).toBeGreaterThan(t.lastIndexOf('reasoning.delta'))
      c.ws.close()
    })

    it('meanwhile streams the commentary as deltas, then seals it with message.interim already_streamed between two tools', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'meanwhile look at it' })
      await c.done()
      const evs = c.frames.filter((f) => f.method === 'event').map((f) => f.params)
      const t = evs.map((e) => e.type)
      const i = t.indexOf('message.interim')
      expect(t.indexOf('tool.complete')).toBeLessThan(i)
      expect(t.lastIndexOf('tool.start')).toBeGreaterThan(i)
      const interim = evs[i].payload
      expect(interim).toMatchObject({ text: 'Meanwhile I check the other file too…', already_streamed: true, segment: 1 })
      expect(typeof interim.turn_id).toBe('string')
      expect(evs[i - 1]).toMatchObject({ type: 'message.delta', payload: { text: interim.text } })
      // persisted per segment: the commentary is the content of the assistant row that called grep
      const rows = (await get(`/api/sessions/${c.result.stored_session_id}/messages`)).messages
      expect(rows.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant'])
      expect(rows[3]).toMatchObject({ content: interim.text })
      expect(rows[3].tool_calls[0].function.name).toBe('grep')
      expect(rows[5].content).toContain('W47')
      c.ws.close()
    })

    it('"ask me" sends a clarify request; answers and cancel both work', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'ask me back' })
      const req = await c.until((f) => f.method === 'clarify')
      expect(req.params.questions[0]).toMatchObject({ qid: 'q1', multi_select: false })
      c.reply(req, { answers: { q1: 'Version A' }, outcome: 'submitted' })
      expect((await c.done()).params.payload.text).toContain('Version A')
      const c2 = await chat()
      await c2.rpc('prompt.submit', { session_id: c2.rid, text: 'ask me back' })
      const req2 = await c2.until((f) => f.method === 'clarify')
      c2.reply(req2, {})
      expect((await c2.done()).params.payload.text).toContain('You skipped')
      c.ws.close()
      c2.ws.close()
    })

    it('password sends a sudo request answered with {value}', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'password needed' })
      const req = await c.until((f) => f.method === 'sudo')
      c.reply(req, { value: '' })
      expect((await c.done()).params.payload.text).toContain('without the password')
      c.ws.close()
    })

    it('forward answers prompt.submit like a prompt forwarded to the gateway owner, with no stream here', async () => {
      const c = await chat()
      const r = await c.rpc('prompt.submit', { session_id: c.rid, text: 'forward it to the gateway' })
      expect(r.result).toMatchObject({ status: 'queued', forwarded: true })
      expect(typeof r.result.admission_id).toBe('string')
      await new Promise((res) => setTimeout(res, 30))
      expect(c.types().filter((t) => t.startsWith('message.'))).toEqual([])
      c.ws.close()
    })

    it('interrupt with no running turn answers not_interrupted', async () => {
      const c = await chat()
      expect((await c.rpc('session.interrupt', { session_id: c.rid })).result).toMatchObject({ status: 'not_interrupted', interrupted: false })
      c.ws.close()
    })

    it('taken answers prompt.submit with 4090 SESSION_NOT_OWNED', async () => {
      const c = await chat()
      const r = await c.rpc('prompt.submit', { session_id: c.rid, text: 'taken session' })
      expect(r.error).toMatchObject({ code: 4090, data: { reason: 'SESSION_NOT_OWNED' } })
      c.ws.close()
    })

    it('error sends an error event then message.complete status error', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'make an error' })
      const done = await c.done()
      expect(done.params.payload.status).toBe('error')
      const t = c.types()
      expect(t.indexOf('error')).toBeGreaterThan(-1)
      expect(t.indexOf('error')).toBeLessThan(t.indexOf('message.complete'))
      c.ws.close()
    })

    it('first submit sends session.title once; the session is then persisted and resumable', async () => {
      const c = await chat()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'A new conversation starts' })
      await c.done()
      await c.rpc('prompt.submit', { session_id: c.rid, text: 'second' })
      await c.until((f) => f.params?.type === 'message.complete' && c.types().filter((x) => x === 'message.complete').length === 2)
      expect(c.types().filter((x) => x === 'session.title')).toHaveLength(1)
      const stored = c.result.stored_session_id
      const list = await get('/api/sessions?profile=default&limit=100')
      expect(list.sessions.find((x) => x.id === stored)).toMatchObject({ title: 'A new conversation starts', message_count: 8 })
      const msgs = await get(`/api/sessions/${stored}/messages`)
      expect(msgs.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant'])
      expect(msgs.messages[0].content).toBe('A new conversation starts')
      const res = await c.rpc('session.resume', { session_id: stored })
      expect(res.result.session_key).toBe(stored)
      expect(res.result.messages.length).toBe(msgs.messages.length)
      c.ws.close()
    })
  })
})

describe('round 24: bot lifecycle endpoints', () => {
  const send = (p, method, body) => fetch(`${mock.url}${p}`, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })

  it('POST /api/profiles validates the name like the engine and creates a served profile', async () => {
    expect((await send('/api/profiles', 'POST', { name: '-abc' })).status).toBe(400)
    expect((await send('/api/profiles', 'POST', { name: 'hermes' })).status).toBe(400)
    const taken = await send('/api/profiles', 'POST', { name: 'vesper' })
    expect(taken.status).toBe(400)
    expect((await taken.json()).detail).toContain('already exists')
    const r = await (await send('/api/profiles', 'POST', { name: 'piper', clone_from: 'default', description: 'PPC.', keep_skills: ['web-research'] })).json()
    expect(r).toMatchObject({ ok: true, name: 'piper', warnings: [] })
    const { profiles } = await get('/api/profiles')
    expect(profiles.find((x) => x.name === 'piper')).toMatchObject({ gateway_running: true, has_alias: true, description: 'PPC.' })
  })

  it('gateway start on a served profile is 409; stop of a working bot needs interrupt', async () => {
    const served = await send('/api/gateway/start?profile=piper', 'POST')
    expect(served.status).toBe(409)
    expect((await served.json()).detail).toContain('already serves')
    const live = await send('/api/gateway/stop?profile=vesper', 'POST')
    expect(live.status).toBe(409)
    expect((await live.json()).detail).toContain('live session')
    expect((await send('/api/gateway/stop?profile=vesper&interrupt=true', 'POST')).status).toBe(200)
    expect((await get('/api/profiles')).profiles.find((x) => x.name === 'vesper').gateway_running).toBe(false)
    expect((await send('/api/gateway/start?profile=vesper', 'POST')).status).toBe(200)
    expect((await send('/api/gateway/stop?profile=default', 'POST')).status).toBe(400)
  })

  it('config raw: the allowlist yaml per profile, writable; an unknown profile is 404', async () => {
    expect((await get('/api/config/raw?profile=vesper')).yaml).toContain('command_allowlist')
    await send('/api/config/raw?profile=vesper', 'PUT', { yaml_text: 'command_allowlist: []\n', profile: 'vesper' })
    expect((await get('/api/config/raw?profile=vesper')).yaml).toBe('command_allowlist: []\n')
    expect((await send('/api/config/raw?profile=missing', 'GET')).status).toBe(404)
  })

  it('SOUL.md per profile: empty for a fixture, writable; an unknown profile is 404', async () => {
    expect(await get('/api/profiles/vesper/soul')).toEqual({ content: '', exists: false })
    await send('/api/profiles/vesper/soul', 'PUT', { content: 'Be brief.' })
    expect(await get('/api/profiles/vesper/soul')).toEqual({ content: 'Be brief.', exists: true })
    expect((await send('/api/profiles/missing/soul', 'GET')).status).toBe(404)
  })

  it('cron create, pause, resume; the list filters by profile', async () => {
    const job = await (await send('/api/cron/jobs?profile=piper', 'POST', { name: 'Weekly', schedule: '0 8 * * 1', prompt: 'x' })).json()
    expect((await get('/api/cron/jobs?profile=piper')).map((j) => j.id)).toEqual([job.id])
    expect((await send(`/api/cron/jobs/${job.id}/pause?profile=piper`, 'POST')).status).toBe(200)
    expect((await get('/api/cron/jobs?profile=piper'))[0]).toMatchObject({ enabled: false, state: 'paused' })
    await send(`/api/cron/jobs/${job.id}/resume?profile=piper`, 'POST')
    expect((await get('/api/cron/jobs?profile=piper'))[0]).toMatchObject({ enabled: true, state: 'scheduled' })
    expect((await send('/api/cron/jobs/missing/pause', 'POST')).status).toBe(404)
  })

  it('a created profile has its own toolsets and Telegram; a 409conflict token fails at the gateway', async () => {
    await send('/api/tools/toolsets/terminal?profile=piper', 'PUT', { enabled: false, profile: 'piper' })
    expect((await get('/api/tools/toolsets?profile=piper')).find((t) => t.name === 'terminal').enabled).toBe(false)
    await send('/api/messaging/platforms/telegram?profile=piper', 'PUT', { enabled: true, env: { TELEGRAM_BOT_TOKEN: '1:409conflict' } })
    const tg = (await get('/api/messaging/platforms?profile=piper')).platforms.find((x) => x.id === 'telegram')
    expect(tg).toMatchObject({ enabled: true, state: 'fatal' })
    expect(tg.error_message).toContain('Conflict')
    await send('/api/messaging/platforms/telegram?profile=piper', 'PUT', { enabled: true, env: { TELEGRAM_BOT_TOKEN: '1:jo' } })
    expect((await get('/api/messaging/platforms?profile=piper')).platforms[0].state).toBe('connected')
  })

  it('export, delete (default refused, settlement_pending for sage-pending)', async () => {
    expect(await (await send('/api/profiles/piper/export', 'POST', { output: '/d/piper.tar.gz' })).json()).toMatchObject({ archive: '/d/piper.tar.gz' })
    expect((await send('/api/profiles/default', 'DELETE')).status).toBe(400)
    expect((await send('/api/profiles/missing', 'DELETE')).status).toBe(404)
    expect(await (await send('/api/profiles/piper', 'DELETE')).json()).toEqual({ ok: true })
    expect((await get('/api/profiles')).profiles.some((x) => x.name === 'piper')).toBe(false)
    expect(await get('/api/cron/jobs?profile=all')).not.toContainEqual(expect.objectContaining({ profile: 'piper' }))
    await send('/api/profiles', 'POST', { name: 'sage-pending' })
    expect(await (await send('/api/profiles/sage-pending', 'DELETE')).json()).toMatchObject({ ok: true, settlement_pending: true, retry_command: 'hermes profile settle sage-pending' })
  })

  it('onboarding endpoints answer', async () => {
    const bad = await (await post('/api/providers/validate', { provider: 'anthropic', api_key: 'bad' })).json()
    expect(bad).toEqual({ ok: false, reason: 'invalid_key' })
    const good = await (await post('/api/providers/validate', { provider: 'anthropic', api_key: 'sk-ant-x' })).json()
    expect(good).toEqual({ ok: true })
    const rec = await get('/api/model/recommended-default?provider=anthropic')
    expect(typeof rec.model).toBe('string')
    expect(rec.model.length).toBeGreaterThan(0)
    const oauth = await get('/api/providers/oauth')
    expect(Array.isArray(oauth.providers)).toBe(true)
    expect((await post('/api/env', { key: 'ANTHROPIC_API_KEY', value: 'sk-ant-x', profile: 'default' }, 'PUT')).status).toBe(200)
    const created = await (await post('/api/plugins/kanban/tasks?board=product', { title: 'Getting started', body: 'Hi', assignee: 'dev', status: 'ready' })).json()
    expect(typeof created.id).toBe('string')
    const board = await get('/api/plugins/kanban/board?board=product')
    const all = board.columns.flatMap((c) => c.tasks)
    expect(all.find((t) => t.id === created.id)).toMatchObject({ title: 'Getting started', assignee: 'dev', status: 'ready' })
  })
})

describe('projects for the dev UI', () => {
  it('a board made for a project is listed, and making it again keeps its tasks', async () => {
    const made = await (await post('/api/plugins/kanban/boards', { slug: 'spring-fair', name: 'Spring fair' })).json()
    expect(made.board).toMatchObject({ slug: 'spring-fair', name: 'Spring fair' })
    await post('/api/plugins/kanban/tasks?board=spring-fair', { title: 'Book the stand', assignee: 'default', status: 'todo' })
    await post('/api/plugins/kanban/boards', { slug: 'spring-fair', name: 'Spring fair 2' })
    const { boards } = await get('/api/plugins/kanban/boards')
    expect(boards.find((b) => b.slug === 'spring-fair')).toMatchObject({ name: 'Spring fair 2', total: 1 })
    expect((await post('/api/plugins/kanban/boards', { slug: '../x' })).status).toBe(400)
  })

  it('a job run now leaves a finished run with its conversation', async () => {
    const job = await (await post('/api/cron/jobs?profile=nim', { name: 'Price list', prompt: 'Collect the prices.', schedule: '0 9 * * *' })).json()
    expect((await post(`/api/cron/jobs/${job.id}/trigger?profile=nim`)).status).toBe(200)
    const { runs } = await get(`/api/cron/jobs/${job.id}/runs`)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ source: 'cron', cron_job_id: job.id, profile: 'nim' })
    const conv = await get(`/api/sessions/${runs[0].id}/messages?profile=nim`)
    expect(conv.messages.map((x) => x.role)).toEqual(['user', 'assistant'])
    expect((await get('/api/cron/jobs?profile=nim')).find((j) => j.id === job.id).latest_execution.status).toBe('success')
    expect((await post('/api/cron/jobs/nope/trigger')).status).toBe(404)
  })

  it('the fixtures load in the app\'s store as they are, with a waiting proposal, and are never written over', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { writeProjects } = await import('./server.mjs')
    const { ProjectStore } = await import('../../src/main/projects/store')
    const { StateFile } = await import('../../src/main/state-file')
    const dir = mkdtempSync(join(tmpdir(), 'mock-projects-'))
    try {
      expect(writeProjects(dir)).toMatch(/^written/)
      const store = new ProjectStore(new StateFile(join(dir, 'nisso-projects.json')))
      expect(store.list().map((p) => p.name)).toEqual(['Spring fair', 'Acme blog'])
      expect(store.list({ archived: true }).map((p) => p.name)).toEqual(['Black Friday campaign'])
      const blog = store.list().find((p) => p.name === 'Acme blog')
      expect(store.links(blog.id).map((r) => `${r.kind}:${r.key}`).sort()).toEqual([
        'session:nim/20261120_101500_n0n0n1', 'session:nim/20261121_083000_ddeeff', 'task:product/t_bl2', 'task:product/t_mx48'
      ])
      expect(store.proposals().filter((p) => p.status === 'waiting').map((p) => p.name)).toEqual(['Blog SEO'])
      writeFileSync(join(dir, 'nisso-projects.json'), '{}')
      expect(writeProjects(dir)).toMatch(/left as it is$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
