// Mock engine dashboard server for development and visual checks. In-memory only; no real credentials.
// Usage: node scripts/mock-engine/server.mjs --port 9799 [--emit-review-after <sec>] [--projects-into <dev userData>]
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { applySettingsDemo, COLUMN_ORDER, makeAdmin, makeBoards, makeCron, makeProfiles, makeProjects, makeSessions } from './fixtures.mjs'

const nowS = () => Math.floor(Date.now() / 1000)
const K = '/api/plugins/kanban'
const H = 3600

function bearerPayload() {
  return {
    access_token: `mock-access-${randomBytes(6).toString('hex')}`,
    refresh_token: `mock-refresh-${randomBytes(6).toString('hex')}`,
    token_type: 'Bearer',
    expires_at: nowS() + 12 * 3600,
    provider: 'basic',
    user_id: 'mock-user'
  }
}

export async function startMock({ port = 0, emitReviewAfter = 0, chatStepMs = 60, host = '127.0.0.1', deleteDelayMs = 600 } = {}) {
  const profiles = makeProfiles()
  const boards = makeBoards()
  const { sessions, messages } = makeSessions()
  const cron = makeCron()
  const admin = makeAdmin()
  /** Per-profile config.yaml text written through PUT /api/config/raw. */
  const configRaw = new Map()
if (process.env.MOCK_DEMO_SETTINGS === '1') applySettingsDemo(admin)
  admin.effort ??= 'medium'
  const uploads = new Map()
  // Round 24: profiles created through POST /api/profiles keep their own toolsets, MCP servers, skills and Telegram.
  const created = new Map() // name -> { toolsets: {name: bool}, mcp: [...], keep: string[]|null, telegram: {token, users}|null }
  const assets = new Map() // `${profile}:${asset}` -> data url
  const souls = new Map() // fixture profile -> SOUL.md text written through PUT /api/profiles/:name/soul
  const screenToolsets = { browser: true, computer_use: true }
  const cua = { accessibility: true, screen_recording: true }
  const lastAttach = new Map() // stored session id -> paths staged via file.attach/image.attach
  const tickets = new Map() // ticket -> expiry (ms)
  const eventLog = Object.fromEntries(Object.keys(boards).map((b) => [b, []]))
  const subs = new Set() // { board, ws }
  const timers = new Set()
  let seq = 100

  // ---------- kanban helpers ----------
  const findTask = (slug, id) => boards[slug]?.tasks.find((t) => t.id === id)
  const emit = (slug, task_id, kind, payload = null) => {
    const e = { id: ++seq, task_id, run_id: null, kind, payload, created_at: nowS() }
    eventLog[slug].push(e)
    for (const s of subs) if (s.board === slug) flush(s)
  }
  const flush = (s) => {
    const fresh = eventLog[s.board].filter((e) => e.id > s.cursor)
    if (!fresh.length || s.ws.readyState !== 1) return
    s.cursor = fresh[fresh.length - 1].id
    s.ws.send(JSON.stringify({ events: fresh, cursor: s.cursor }))
  }
  const latestEventId = (slug) => eventLog[slug].at(-1)?.id ?? seq
  const counts = (slug) => {
    const c = {}
    for (const t of boards[slug].tasks) c[t.status] = (c[t.status] ?? 0) + 1
    return c
  }
  const view = (slug) => ({
    columns: COLUMN_ORDER.map((name) => ({ name, tasks: boards[slug].tasks.filter((t) => t.status === name) })),
    tenants: [],
    assignees: [...new Set(boards[slug].tasks.map((t) => t.assignee).filter(Boolean))],
    latest_event_id: latestEventId(slug),
    now: nowS()
  })

  function patchTask(slug, task, body) {
    const prev = task.status
    if (body.status === 'running') return [400, { detail: 'running is not settable' }]
    for (const k of ['assignee', 'priority', 'title', 'body', 'result']) if (k in body) task[k] = body[k]
    if (typeof body.summary === 'string') task.latest_summary = body.summary
    if (body.status && body.status !== prev) {
      task.status = body.status
      if (body.status === 'done') {
        task.completed_at = nowS()
        emit(slug, task.id, 'completed', { summary: body.summary ?? body.result ?? null })
      } else if (body.status === 'blocked') {
        emit(slug, task.id, 'blocked', { reason: body.block_reason ?? null })
      } else if (body.status === 'review') {
        emit(slug, task.id, 'review_requested', null)
      } else if (prev === 'review' && (body.status === 'ready' || body.status === 'todo')) {
        emit(slug, task.id, 'review_reopened', null)
      } else if (prev === 'blocked' && body.status === 'ready') {
        emit(slug, task.id, 'unblocked', null)
      } else {
        emit(slug, task.id, 'status', { from: prev, to: body.status })
      }
    }
    return [200, { task }]
  }

  // ---------- sessions helpers ----------
  const sessionRows = (q) => {
    let rows = sessions.filter((s) => {
      const p = q.get('profile')
      if (p && p !== 'all' && p !== 'current' && s.profile !== p) return false
      const only = q.get('sources')?.split(',')
      if (only && !only.includes(s.source)) return false
      const ex = q.get('exclude_sources')?.split(',')
      if (ex && ex.includes(s.source)) return false
      if (q.get('archived') === 'exclude' && s.archived) return false
      return s.message_count >= Number(q.get('min_messages') ?? 0)
    })
    rows = [...rows].sort((a, b) => b.last_active - a.last_active)
    const total = rows.length
    const offset = Number(q.get('offset') ?? 0)
    const limit = Math.min(Number(q.get('limit') ?? 20), 100)
    return { sessions: rows.slice(offset, offset + limit), total, limit, offset }
  }

  // ---------- engine admin helpers ----------
  // Like agent/learning_graph.py: memories are MEMORY.md entries first, then USER.md; the id is
  // memory:<source>:<global index>:<fingerprint> (sha256 of the stripped text, 12 hex). Like
  // learning_mutations._locate_memory, a fingerprinted id resolves by its text (so only the edited or
  // deleted entry's own id goes stale); a legacy id without one resolves by position.
  const fingerprint = (body) => createHash('sha256').update(String(body).trim()).digest('hex').slice(0, 12)
  const orderedMemories = () => [...admin.memories.filter((m) => m.source === 'memory'), ...admin.memories.filter((m) => m.source === 'profile')]
  const memoryId = (m, i) => `memory:${m.source}:${i}:${fingerprint(m.body)}`
  const findMemory = (id) => {
    const mm = /^memory:(memory|profile):(\d+)(?::([0-9a-f]+))?$/.exec(String(id ?? ''))
    if (!mm) return [400, `bad memory node id: '${id}'`]
    if (mm[3]) {
      const m = admin.memories.find((x) => x.source === mm[1] && fingerprint(x.body) === mm[3])
      return m ? [200, m] : [400, 'memory node id is stale — refresh the graph']
    }
    const list = orderedMemories()
    const m = list[Number(mm[2])]
    if (!m) return [404, `memory index ${mm[2]} out of range`]
    if (m.source !== mm[1]) return [400, 'memory node id is stale — refresh the graph']
    return [200, m]
  }
  const learningGraph = () => {
    const skillNodes = admin.skills
      .filter((x) => x.provenance === 'agent')
      .map((x) => ({ id: x.name, label: x.name, kind: 'skill', timestamp: nowS() - 5 * 24 * H, category: x.category, useCount: x.usage, state: 'active', createdBy: 'agent', pinned: false }))
    const base = nowS() - 3 * 24 * H
    const memNodes = orderedMemories().map((m, i) => ({
      id: memoryId(m, i),
      label: m.body.split('\n')[0].slice(0, 80),
      kind: 'memory',
      memorySource: m.source,
      timestamp: base + i,
      category: 'memory',
      useCount: 0,
      state: 'active',
      createdBy: 'memory',
      pinned: false
    }))
    return {
      nodes: [...skillNodes, ...memNodes],
      edges: [],
      clusters: [{ category: 'memory', count: memNodes.length }],
      memory: orderedMemories().map((m) => ({ source: m.source, title: m.body.split('\n')[0], body: m.body, fingerprint: fingerprint(m.body) })),
      stats: { memory_nodes: memNodes.length, learned_skills: skillNodes.length }
    }
  }
  const skillPath = (name) => `/Users/mock/.hermes/skills/${name}/SKILL.md`

  // ---------- http ----------
  const readRaw = (req) =>
    new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => resolve(Buffer.concat(chunks)))
    })
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
        } catch {
          resolve({})
        }
      })
    })
  const json = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj))
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://mock')
    const p = u.pathname
    const q = u.searchParams
    const m = req.method ?? 'GET'

    // public
    if (p === '/__mock/cua' && m === 'POST') {
      Object.assign(cua, await readBody(req))
      return json(res, 200, cua)
    }
    if (p === '/api/health') return json(res, 200, { status: 'ok', version: 'mock-0.23.3' })
    if (p === '/api/status') {
      return json(res, 200, { auth_required: true, auth_flows: ['cookie', 'native_pkce'], auth_providers: ['basic'], version: 'mock-0.23.3' })
    }
    if (p === '/auth/native/authorize') {
      const redirect = q.get('redirect_uri')
      const state = q.get('state') ?? ''
      if (!redirect) return json(res, 400, { error: 'invalid_request' })
      const target = new URL(redirect)
      target.searchParams.set('code', 'mock')
      target.searchParams.set('state', state)
      res.writeHead(302, { Location: target.toString() }).end()
      return
    }
    if (p === '/auth/native/token' && m === 'POST') {
      const b = await readBody(req)
      if (b.code !== 'mock') return json(res, 400, { error: 'invalid_grant' })
      return json(res, 200, bearerPayload())
    }
    if (p === '/auth/native/refresh' && m === 'POST') {
      const b = await readBody(req)
      if (!b.refresh_token) return json(res, 401, { error: 'session_expired' })
      return json(res, 200, bearerPayload())
    }

    // everything else needs a Bearer token (presence only)
    if (!/^Bearer\s+\S+/.test(req.headers.authorization ?? '')) return json(res, 401, { error: 'unauthenticated' })

    if (p === '/api/auth/ws-ticket' && m === 'POST') {
      const ticket = randomBytes(12).toString('hex')
      tickets.set(ticket, Date.now() + 30_000)
      return json(res, 200, { ticket, ttl_seconds: 30 })
    }
    if (p === '/api/auth/me') {
      return json(res, 200, { user_id: 'mock-user', email: 'mock@example.com', display_name: 'Mock User', provider: 'basic', expires_at: nowS() + 12 * 3600 })
    }

    // kanban
    if (p.startsWith(K)) {
      const sub = p.slice(K.length)
      const slug = q.get('board') ?? 'product'
      if (sub === '/boards' && m === 'POST') {
        // As the engine: a board that is there keeps its tasks and gets the name.
        const b = await readBody(req)
        const s = String(b.slug ?? '')
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) return json(res, 400, { detail: 'bad slug' })
        if (!boards[s]) {
          boards[s] = { meta: { slug: s, name: s, description: '', icon: '', color: '#6d5efc' }, tasks: [] }
          eventLog[s] = []
        }
        if (b.name) boards[s].meta.name = String(b.name)
        return json(res, 200, { board: boards[s].meta })
      }
      if (sub === '/boards') {
        return json(res, 200, {
          boards: Object.entries(boards).map(([s, b]) => ({
            ...b.meta,
            is_current: s === 'product',
            archived: false,
            counts: counts(s),
            total: b.tasks.length,
            project_name: null
          })),
          current: 'product'
        })
      }
      if (!boards[slug]) return json(res, 404, { detail: `board ${slug} not found` })
      if (sub === '/board') return json(res, 200, view(slug))
      if (sub === '/workers/active') {
        const workers = boards[slug].tasks
          .filter((t) => t.status === 'running')
          .map((t) => ({
            run_id: t.current_run_id,
            task_id: t.id,
            task_title: t.title,
            task_status: t.status,
            task_assignee: t.assignee,
            profile: t.assignee,
            started_at: t.started_at,
            last_heartbeat_at: nowS() - 10
          }))
        return json(res, 200, { workers, count: workers.length, checked_at: nowS() })
      }
      // 28: the wizard's welcome card (Own decision shape: {title, body, assignee, status} -> {id}).
      if (sub === '/tasks' && m === 'POST') {
        const b = await readBody(req)
        const title = String(b.title ?? '').trim()
        if (!title) return json(res, 400, { detail: 'title is required' })
        const status = COLUMN_ORDER.includes(b.status) ? b.status : 'todo'
        const task = {
          ...boards[slug].tasks[0],
          id: `t_new${++seq}`,
          title,
          body: String(b.body ?? ''),
          assignee: typeof b.assignee === 'string' && b.assignee ? b.assignee : null,
          status,
          created_at: nowS(),
          started_at: null,
          completed_at: null,
          current_run_id: null,
          last_heartbeat_at: null,
          block_kind: null,
          result: null,
          latest_summary: null,
          session_id: null,
          comments_list: [],
          comment_count: 0
        }
        boards[slug].tasks.push(task)
        emit(slug, task.id, 'created', null)
        return json(res, 200, { id: task.id, task })
      }
      const mm = sub.match(/^\/tasks\/([^/]+)(\/comments)?$/)
      if (mm) {
        const task = findTask(slug, decodeURIComponent(mm[1]))
        if (!task) return json(res, 404, { detail: 'task not found' })
        if (!mm[2] && m === 'GET') {
          return json(res, 200, {
            task,
            comments: task.comments_list ?? [],
            events: eventLog[slug].filter((e) => e.task_id === task.id),
            attachments: [],
            links: { parents: [], children: [] },
            link_tasks: [],
            child_results: [],
            runs: []
          })
        }
        if (!mm[2] && m === 'PATCH') {
          const [status, out] = patchTask(slug, task, await readBody(req))
          return json(res, status, out)
        }
        if (mm[2] && m === 'POST') {
          const b = await readBody(req)
          ;(task.comments_list ??= []).push({ id: seq + 1, task_id: task.id, author: b.author ?? 'user', body: String(b.body ?? ''), created_at: nowS() })
          task.comment_count = task.comments_list.length
          emit(slug, task.id, 'commented', { author: b.author ?? 'user' })
          return json(res, 200, { ok: true })
        }
      }
      return json(res, 404, { detail: 'not found' })
    }


    // ---------- round 24: bot create / delete / export / gateway / cron writes ----------
    const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
    const RESERVED = new Set(['hermes', 'default', 'test', 'tmp', 'root', 'sudo'])
    const NO_ALIAS = new Set(['chat', 'model', 'gateway', 'setup', 'whatsapp', 'login', 'logout', 'status', 'cron', 'doctor', 'dump', 'config', 'pairing', 'skills', 'tools', 'mcp', 'connectors', 'sessions', 'insights', 'version', 'update', 'uninstall', 'profile', 'plugins', 'acp'])
    /** Bots with a running kanban task: their gateway has a live session (stop without interrupt → 409). */
    const busy = (name) => Object.values(boards).some((b) => b.tasks.some((t) => t.assignee === name && t.status === 'running'))
    if (p === '/api/profiles' && m === 'POST') {
      const b = await readBody(req)
      const name = String(b.name ?? '').trim()
      if (!PROFILE_ID.test(name)) return json(res, 400, { detail: `Invalid profile name '${name}'.` })
      if (RESERVED.has(name)) return json(res, 400, { detail: `'${name}' is a reserved profile name.` })
      if (profiles.some((x) => x.name === name)) return json(res, 400, { detail: `Profile '${name}' already exists.` })
      const src = b.clone_from ? profiles.find((x) => x.name === b.clone_from) : null
      if (b.clone_from && !src) return json(res, 400, { detail: `Source profile '${b.clone_from}' not found.` })
      const keep = Array.isArray(b.keep_skills) && b.keep_skills.length ? b.keep_skills.map(String) : null
      profiles.push({
        name,
        path: `/Users/mock/.hermes/profiles/${name}`,
        is_default: false,
        model: b.model || src?.model || admin.model.model,
        provider: b.provider || src?.provider || admin.model.provider,
        skill_count: keep ? keep.length : admin.skills.length,
        // Like a live multiplexer: the new profile is served right away.
        gateway_running: true,
        description: String(b.description ?? ''),
        display_name: '',
        bot_title: '',
        ui_meta: {},
        has_alias: !NO_ALIAS.has(name)
      })
      created.set(name, {
        toolsets: { web: true, browser: !!src, file: true, code_execution: !!src, terminal: true },
        mcp: src ? admin.mcp.filter((x) => !x.plugin).map((x) => ({ ...x })) : [],
        keep,
        soul: typeof b.soul === 'string' ? b.soul : null,
        telegram: null
      })
      return json(res, 200, { ok: true, name, path: `/Users/mock/.hermes/profiles/${name}`, model_set: true, model_error: null, mcp_written: false, skills_disabled: 0, hub_installs: [], soul_set: typeof b.soul === 'string', warnings: [] })
    }
    // SOUL.md of a profile: the created bot's text, '' for the fixtures (like a profile without SOUL.md).
    const ps = p.match(/^\/api\/profiles\/([^/]+)\/soul$/)
    if (ps) {
      const name = decodeURIComponent(ps[1])
      if (name !== 'default' && !profiles.some((x) => x.name === name)) return json(res, 404, { detail: `Profile '${name}' not found.` })
      const c = created.get(name)
      const text = c ? (c.soul ?? '') : (souls.get(name) ?? '')
      if (m === 'GET') return json(res, 200, { content: text, exists: text !== '' })
      if (m === 'PUT') {
        const b = await readBody(req)
        if (c) c.soul = String(b.content ?? '')
        else souls.set(name, String(b.content ?? ''))
        return json(res, 200, { ok: true })
      }
    }
    const pd = p.match(/^\/api\/profiles\/([^/]+)(\/export)?$/)
    if (pd && m === 'DELETE' && !pd[2]) {
      const name = decodeURIComponent(pd[1])
      if (name === 'default') return json(res, 400, { detail: 'The default profile cannot be deleted.' })
      const i = profiles.findIndex((x) => x.name === name)
      if (i < 0) return json(res, 404, { detail: `Profile '${name}' not found.` })
      await new Promise((r) => setTimeout(r, deleteDelayMs)) // the real call blocks while the gateway stops
      profiles.splice(i, 1)
      created.delete(name)
      cron.jobs = cron.jobs.filter((j) => j.profile !== name)
      if (name === 'sage-pending') return json(res, 200, { ok: true, settlement_pending: true, retry_command: `hermes profile settle ${name}` })
      return json(res, 200, { ok: true })
    }
    if (pd && pd[2] && m === 'POST') {
      const name = decodeURIComponent(pd[1])
      if (!profiles.some((x) => x.name === name)) return json(res, 404, { detail: `Profile '${name}' not found.` })
      const b = await readBody(req)
      return json(res, 200, { ok: true, archive: String(b.output || `/Users/mock/.hermes/exports/${name}.tar.gz`) })
    }
    if ((p === '/api/gateway/start' || p === '/api/gateway/stop') && m === 'POST') {
      const name = q.get('profile') || 'default'
      const prof = profiles.find((x) => x.name === name)
      if (!prof) return json(res, 404, { detail: `Profile '${name}' not found.` })
      if (p.endsWith('/start')) {
        // The real engine wording (web_server_gateway.py multiplexed_profile_refusal). A profile named `solo*` has no host
        // gateway to join: the other 409 (a refusal), so the app's refusal path can be tried.
        if (/^solo/.test(name)) return json(res, 409, { detail: `Profile '${name}' does not get a gateway of its own: one host gateway serves every profile. Install or start it from the default profile (hermes gateway install).` })
        if (prof.gateway_running) return json(res, 409, { detail: `The default gateway already serves profile '${name}' as a multiplexer; start it from the default profile instead of a separate gateway for this profile.` })
        prof.gateway_running = true
        return json(res, 200, { ok: true, profile: name })
      }
      if (name === 'default') return json(res, 400, { detail: 'Stopping the default gateway stops every multiplexed profile.' })
      if (busy(name) && q.get('interrupt') !== 'true')
        return json(res, 409, { detail: `Refusing to stop the gateway: 1 live session(s) would be interrupted.\n  • ${name}: kanban task\n  Let them finish, or interrupt them deliberately:\n    POST /api/gateway/stop?interrupt=true   # interrupts 1 live session(s)` })
      prof.gateway_running = false
      return json(res, 200, { ok: true, profile: name, parked: true })
    }
    if (p === '/api/cron/jobs' && m === 'POST') {
      const b = await readBody(req)
      const prof = q.get('profile') || 'default'
      const expr = String(b.schedule ?? '').trim()
      if (!expr) return json(res, 400, { detail: 'schedule is required' })
      const job = {
        id: `cron_${randomBytes(3).toString('hex')}`,
        name: String(b.name || expr),
        prompt: String(b.prompt ?? ''),
        schedule: { kind: 'cron', expr, display: expr },
        schedule_display: expr,
        enabled: true,
        state: 'scheduled',
        next_run_at: null,
        last_run_at: null,
        last_error: null,
        latest_execution: null,
        live_execution: null,
        deliver: String(b.deliver || 'local'),
        profile: prof,
        profile_name: prof,
        is_default_profile: prof === 'default'
      }
      cron.jobs.push(job)
      return json(res, 200, job)
    }
    const ct = p.match(/^\/api\/cron\/jobs\/([^/]+)\/trigger$/)
    if (ct && m === 'POST') {
      // Runs at once: a finished run with its conversation, as the engine leaves one.
      const job = cron.jobs.find((j) => j.id === decodeURIComponent(ct[1]))
      if (!job) return json(res, 404, { detail: 'job not found' })
      const t = nowS()
      const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_run_${randomBytes(3).toString('hex')}`
      const at = new Date(t * 1000).toISOString()
      const run = { id, source: 'cron', title: job.name, preview: 'Done: the run went through.', started_at: t - 5, ended_at: t, last_active: t, message_count: 2, cron_job_id: job.id, cron_execution_id: `ex_${id}`, is_active: false, scheduler_owned: true, profile: job.profile }
      ;(cron.runs[job.id] ??= []).unshift(run)
      sessions.unshift({ ...run, tool_call_count: 0, model: 'claude-opus-5-5', cwd: null, parent_session_id: null, _lineage_root_id: id, archived: false, pinned: false })
      messages[id] = [
        { id: 1, session_id: id, role: 'user', content: job.prompt, timestamp: t - 5, display_kind: 'normal', message_uid: `${id}-1` },
        { id: 2, session_id: id, role: 'assistant', content: 'Done: the run went through.', timestamp: t, finish_reason: 'stop', display_kind: 'normal', message_uid: `${id}-2` }
      ]
      Object.assign(job, { last_run_at: at, latest_execution: { id: `ex_${id}`, status: 'success', claimed_at: at, error: null } })
      return json(res, 200, { ok: true })
    }
    const cj = p.match(/^\/api\/cron\/jobs\/([^/]+)\/(pause|resume)$/)
    if (cj && m === 'POST') {
      const job = cron.jobs.find((j) => j.id === decodeURIComponent(cj[1]))
      if (!job) return json(res, 404, { detail: 'job not found' })
      job.enabled = cj[2] === 'resume'
      job.state = cj[2] === 'resume' ? 'scheduled' : 'paused'
      return json(res, 200, { ok: true, job })
    }
    // A created profile's own toolsets, MCP servers, skills and Telegram channel.
    const mine = created.get(q.get('profile') || '')
    if (mine) {
      if (p === '/api/tools/toolsets' && m === 'GET') {
        const L = { web: 'Web Search & Scraping', browser: 'Browser Automation', file: 'File Operations', code_execution: 'Code Execution', terminal: 'Terminal & Processes' }
        return json(res, 200, Object.entries(L).map(([name, label]) => ({ name, label, description: '', platform_label: 'cli', enabled: !!mine.toolsets[name], configured: true, tools: [name] })))
      }
      const ts = p.match(/^\/api\/tools\/toolsets\/([^/]+)$/)
      if (ts && m === 'PUT') {
        mine.toolsets[decodeURIComponent(ts[1])] = Boolean((await readBody(req)).enabled)
        return json(res, 200, { ok: true })
      }
      if (p === '/api/mcp/servers' && m === 'GET') return json(res, 200, { servers: mine.mcp })
      const mm2 = p.match(/^\/api\/mcp\/servers\/([^/]+)\/enabled$/)
      if (mm2 && m === 'PUT') {
        const srv = mine.mcp.find((x) => x.name === decodeURIComponent(mm2[1]))
        if (!srv) return json(res, 404, { detail: 'Server not found' })
        srv.enabled = Boolean((await readBody(req)).enabled)
        return json(res, 200, { ok: true })
      }
      if (p === '/api/skills' && m === 'GET') return json(res, 200, admin.skills.map(({ content, ...rest }) => ({ ...rest, enabled: mine.keep ? mine.keep.includes(rest.name) : rest.enabled })))
      if (p === '/api/messaging/platforms' && m === 'GET') {
        const prof = profiles.find((x) => x.name === q.get('profile'))
        const t = mine.telegram
        const conflict = t && /409conflict/.test(t.token)
        const state = !t ? 'disabled' : !prof?.gateway_running ? 'disabled' : conflict ? 'fatal' : 'connected'
        return json(res, 200, {
          platforms: [
            { id: 'telegram', name: 'Telegram', description: '', docs_url: null, enabled: !!t, configured: !!t, gateway_running: !!prof?.gateway_running, state, error_message: conflict && prof?.gateway_running ? 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' : null, env_vars: [] },
            { id: 'slack', name: 'Slack', description: '', docs_url: null, enabled: false, configured: false, gateway_running: !!prof?.gateway_running, state: 'disabled', error_message: null, env_vars: [] }
          ]
        })
      }
    }
    const mp = p.match(/^\/api\/messaging\/platforms\/([^/]+)(\/test)?$/)
    if (mp && (m === 'PUT' || m === 'POST')) {
      const prof = q.get('profile') || 'default'
      const own = created.get(prof)
      if (mp[2]) return json(res, 200, { ok: true, message: 'The token is valid.' })
      const b = await readBody(req)
      if (own && decodeURIComponent(mp[1]) === 'telegram') {
        if (b.enabled === false) own.telegram = null
        else if (b.env?.TELEGRAM_BOT_TOKEN) own.telegram = { token: String(b.env.TELEGRAM_BOT_TOKEN), users: String(b.env.TELEGRAM_ALLOWED_USERS ?? '') }
      }
      return json(res, 200, { ok: true })
    }

    // cron
    if (p === '/api/cron/jobs') {
      const prof = q.get('profile')
      return json(res, 200, prof && prof !== 'all' && profiles.some((x) => x.name === prof) ? cron.jobs.filter((j) => j.profile === prof) : cron.jobs)
    }
    const cr = p.match(/^\/api\/cron\/jobs\/([^/]+)\/runs$/)
    if (cr) return json(res, 200, { runs: cron.runs[cr[1]] ?? [], limit: Number(q.get('limit') ?? 20) })

    // engine admin: skills, mcp, learning graph, model (hermes_cli/web_routers/*)
    const isAdmin = /^\/api\/(skills|mcp\/servers|learning\/|model\/)/.test(p)
    if (isAdmin && q.get('profile') && !profiles.some((x) => x.name === q.get('profile'))) {
      return json(res, 404, { detail: `Profile '${q.get('profile')}' not found` })
    }
    if (p === '/api/skills' && m === 'GET') return json(res, 200, admin.skills.map(({ content, ...rest }) => rest))
    if (p === '/api/skills/toggle' && m === 'PUT') {
      const b = await readBody(req)
      const sk = admin.skills.find((x) => x.name === b.name)
      if (sk) sk.enabled = Boolean(b.enabled)
      return json(res, 200, { ok: true, name: b.name, enabled: Boolean(b.enabled) })
    }
    if (p === '/api/skills/content' && m === 'GET') {
      const sk = admin.skills.find((x) => x.name === q.get('name'))
      if (!sk) return json(res, 404, { detail: `Skill '${q.get('name')}' not found.` })
      return json(res, 200, { name: sk.name, content: sk.content, path: skillPath(sk.name) })
    }
    if (p === '/api/skills/content' && m === 'PUT') {
      const b = await readBody(req)
      const sk = admin.skills.find((x) => x.name === b.name)
      if (!sk) return json(res, 404, { detail: `Skill '${b.name}' not found.` })
      const md = String(b.content ?? '')
      // Like the skill manager's validation: SKILL.md must open with YAML frontmatter naming the skill.
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
      if (!fm) return json(res, 400, { detail: 'SKILL.md must start with YAML frontmatter (---).' })
      if (!/^name:/m.test(fm[1])) return json(res, 400, { detail: "Frontmatter must include 'name' field." })
      sk.content = md
      return json(res, 200, { success: true, message: `Skill '${sk.name}' updated.`, path: skillPath(sk.name) })
    }
    if (p === '/api/mcp/servers' && m === 'GET') return json(res, 200, { servers: [...admin.mcp].sort((a, b) => a.name.localeCompare(b.name)) })
    const me = p.match(/^\/api\/mcp\/servers\/([^/]+)\/enabled$/)
    if (me && m === 'PUT') {
      const name = decodeURIComponent(me[1])
      const b = await readBody(req)
      const srv = admin.mcp.find((x) => x.name === name)
      if (srv?.plugin) return json(res, 409, { detail: `Server '${name}' is provided by plugin '${srv.plugin}' and cannot be modified` })
      if (!srv) return json(res, 404, { detail: `Server '${name}' not found` })
      srv.enabled = Boolean(b.enabled)
      return json(res, 200, { ok: true, name, enabled: srv.enabled })
    }
    if (p === '/api/learning/graph' && m === 'GET') return json(res, 200, learningGraph())
    if (p === '/api/learning/node') {
      const b = m === 'GET' ? { id: q.get('id') } : await readBody(req)
      const id = String(b.id ?? '')
      if (!id.startsWith('memory:')) {
        // Skill nodes: the app never writes them (DELETE would archive the skill on the real server).
        const sk = admin.skills.find((x) => x.name === id)
        if (m === 'GET' && sk) return json(res, 200, { ok: true, kind: 'skill', id, label: id, content: sk.content })
        return json(res, m === 'GET' ? 404 : 400, { detail: `skill '${id}' not found` })
      }
      const [st, found] = findMemory(id)
      if (st !== 200) return json(res, m === 'GET' ? 404 : st, { detail: found })
      if (m === 'GET') return json(res, 200, { ok: true, kind: 'memory', id, label: found.body.split('\n')[0].slice(0, 80), content: found.body.trim() })
      const file = found.source === 'memory' ? 'MEMORY.md' : 'USER.md'
      if (m === 'DELETE') {
        admin.memories.splice(admin.memories.indexOf(found), 1)
        return json(res, 200, { ok: true, message: `deleted memory from ${file}` })
      }
      if (m === 'PUT') {
        const body = String(b.content ?? '').trim()
        if (!body) return json(res, 400, { detail: 'empty memory — use delete to remove it' })
        found.body = body
        return json(res, 200, { ok: true, message: `updated memory in ${file}` })
      }
    }
    if (p === '/api/model/info' && m === 'GET') {
      return json(res, 200, {
        model: admin.model.model,
        provider: admin.model.provider,
        auto_context_length: 200000,
        config_context_length: 0,
        effective_context_length: 200000,
        capabilities: { supports_tools: true, supports_vision: true, supports_reasoning: true, context_window: 200000, max_output_tokens: 64000, model_family: 'claude' }
      })
    }
    if (p === '/api/model/options' && m === 'GET') {
      return json(res, 200, {
        providers: admin.providers.map((x) => ({ ...x, is_current: x.slug === admin.model.provider, total_models: x.models.length, ...(x.slug === 'anthropic' ? { usage: { windows: [{ label: 'Current week', used_percent: 62, resets_at: new Date(Date.now() + 3 * 86400000).toISOString() }, { label: 'Current session', used_percent: 18, resets_at: new Date(Date.now() + (2 * 60 + 10) * 60000).toISOString() }] } } : {}) })),
        model: admin.model.model,
        provider: admin.model.provider
      })
    }
    if (p === '/api/model/set' && m === 'POST') {
      const b = await readBody(req)
      const scope = String(b.scope ?? '').trim().toLowerCase()
      if (scope !== 'main' && scope !== 'auxiliary') return json(res, 400, { detail: "scope must be 'main' or 'auxiliary'" })
      const provider = String(b.provider ?? '').trim()
      const model = String(b.model ?? '').trim()
      if (model && !b.confirm_expensive_model && admin.expensive.has(model)) {
        return json(res, 200, {
          ok: false,
          scope,
          provider,
          model,
          confirm_required: true,
          confirm_message: `${model} costs about five times more per token than the current model.`
        })
      }
      if (scope === 'main') Object.assign(admin.model, { provider, model })
      // Like the real server: reasoning_effort is applied to auxiliary slots only; main effort lives in agent.reasoning_effort.
      if (scope === 'auxiliary' && typeof b.reasoning_effort === 'string') admin.auxEffort = b.reasoning_effort
      return json(res, 200, { ok: true, scope, provider, model, base_url: '', gateway_tools: [], stale_aux: [] })
    }
    // A profile's raw config.yaml (the app reads and trims `command_allowlist` from it). Unknown profile = 404.
    if (p === '/api/config/raw' && m === 'GET') {
      const name = q.get('profile') || 'default'
      if (!profiles.some((x) => x.name === name)) return json(res, 404, { detail: `Profile '${name}' does not exist.` })
      return json(res, 200, { yaml: configRaw.get(name) ?? (name === 'default' || name === 'vesper' ? 'model:\n  default: claude-opus-5-5\ncommand_allowlist:\n  - git status\n  - npm run build\n  - npx lighthouse\n  - curl -I\n' : 'model:\n  default: claude-opus-5-5\n'), path: `/Users/mock/.hermes/profiles/${name}/config.yaml` })
    }
    if (p === '/api/config/raw' && m === 'PUT') {
      const b = await readBody(req)
      configRaw.set(q.get('profile') || 'default', String(b.yaml_text ?? ''))
      return json(res, 200, { ok: true })
    }
    // Effort-only config write (deep-merged like the real PUT /api/config).
    if (p === '/api/config' && m === 'GET') return json(res, 200, { agent: { reasoning_effort: admin.effort } })
    if (p === '/api/config' && m === 'PUT') {
      const b = await readBody(req)
      const e = b?.config?.agent?.reasoning_effort
      if (typeof e === 'string') admin.effort = e
      return json(res, 200, { ok: true })
    }
    // Staged uploads (real: multipart `file` -> {ok,path,size}; image-upload takes base64 JSON).
    if (p === '/api/chat/file-upload' && m === 'POST') {
      const raw = await readRaw(req)
      const name = /filename="([^"]*)"/.exec(raw.toString('latin1'))?.[1] || 'attachment'
      if (!raw.length) return json(res, 422, { detail: 'file required' })
      const path = `/Users/mock/.hermes/uploads/web-${randomBytes(3).toString('hex')}-${name}`
      uploads.set(path, raw.length)
      return json(res, 200, { ok: true, path, size: raw.length })
    }
    if (p === '/api/chat/image-upload' && m === 'POST') {
      const b = await readBody(req)
      const name = String(b.filename ?? 'pasted-image.png')
      const path = `/Users/mock/.hermes/images/dashboard_${randomBytes(3).toString('hex')}_${name}`
      return json(res, 200, { ok: true, path, name, bytes: String(b.data ?? '').length, mime_type: 'image/png' })
    }

    // Settings pages: per-bot usage, toolsets, messaging channels and .env keys.
    if (p === '/api/analytics/usage' && m === 'GET') {
      const days = Number(q.get('days')) || 7
      const prof = q.get('profile') || 'default'
      const U = { default: [312, 1.4, 820, 14.2], vesper: [96, 0.61, 240, 5.8], basil: [74, 0.38, 130, 3.1], abby: [40, 0.21, 88, 1.95], mira: [35, 0.19, 40, 1.6], rowan: [28, 0.12, 60, 0.9], nim: [9, 0.05, 22, 0.3], sage: [6, 0.04, 15, 0.2] }
      const u = U[prof] ?? [0, 0, 0, 0]
      const k = days === 30 ? 4.1 : 1
      const seed = Object.keys(U).indexOf(prof) + 1
      const daily = Array.from({ length: days }, (_, i) => {
        const d = new Date(Date.now() - (days - 1 - i) * 86400000)
        const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        const t = Math.round((u[1] * 1e6 * k / days) * (0.3 + ((seed * 7 + i * 13) % 15) / 10))
        return { day, input_tokens: Math.round(t * 0.7), output_tokens: Math.round(t * 0.3), estimated_cost: 0, actual_cost: 0 }
      })
      return json(res, 200, { days, totals: { total_sessions: Math.round(u[0] * k), total_input: Math.round(u[1] * 1e6 * k * 0.7), total_output: Math.round(u[1] * 1e6 * k * 0.3), total_actual_cost: u[3] * k, total_estimated_cost: 0 }, tools: [{ name: 'all', count: Math.round(u[2] * k) }], daily })
    }
    if (p === '/api/tools/toolsets' && m === 'GET') {
      const prof = q.get('profile') || 'default'
      const n = { default: 18, vesper: 11, basil: 9, abby: 7 }[prof] ?? 5
      const on = (name) => (screenToolsets[`${prof}/${name}`] ?? screenToolsets[name]) === true
      const ts = (name, label, description, tools) => ({ name, label, description, platform_label: 'cli', enabled: on(name), configured: true, tools })
      return json(res, 200, [
        { name: 'terminal', label: 'Terminal', description: 'Run commands', platform_label: 'cli', enabled: true, configured: true, tools: Array.from({ length: n }, (_, i) => 'tool_' + i) },
        ts('browser', 'Browser', 'Open web pages', ['browser_exec']),
        ts('computer_use', 'Computer', 'Use of this computer', ['computer_use'])
      ])
    }
    // Screen tab demo: the browser/computer_use toolsets are writable (in memory only), like PUT on the real server.
    const tsPut = p.match(/^\/api\/tools\/toolsets\/([a-z_]+)$/)
    if (tsPut && m === 'PUT') {
      const b = await readBody(req)
      const prof = b.profile || q.get('profile') || 'default'
      if (process.env.MOCK_SCREEN_FAIL === tsPut[1]) return json(res, 500, { detail: 'mock: not writable' })
      screenToolsets[`${prof}/${tsPut[1]}`] = b.enabled === true
      return json(res, 200, { ok: true })
    }
    if (p === '/api/tools/computer-use/status' && m === 'GET') {
      return json(res, 200, { platform: 'darwin', platform_supported: true, installed: true, version: 'cua-driver 0.58', ready: cua.accessibility && cua.screen_recording, can_grant: true, checks: [], source: null, error: null, ...cua })
    }
    if (p === '/api/fs/read-data-url' && m === 'GET') {
      // Screenshots for the Screen tab demo: only files of MOCK_SCREEN_DIR, by name.
      const dir = process.env.MOCK_SCREEN_DIR
      const file = dir && q.get('path') ? join(dir, basename(q.get('path'))) : null
      if (!file || !existsSync(file)) return json(res, 404, { detail: 'not found' })
      return json(res, 200, { dataUrl: `data:image/png;base64,${readFileSync(file).toString('base64')}` })
    }
    if (p === '/api/messaging/platforms' && m === 'GET') {
      const prof = q.get('profile') || 'default'
      const tg = ['default', 'vesper', 'mira', 'abby', 'basil', 'sage'].includes(prof)
      const sl = prof === 'abby'
      const run = profiles.find((x) => x.name === prof)?.gateway_running ?? false
      const plat = (id, name, on) => ({ id, name, description: '', docs_url: null, enabled: on, configured: on, gateway_running: run, state: on && run ? 'connected' : 'disabled', error_message: null, env_vars: [] })
      return json(res, 200, { platforms: [plat('telegram', 'Telegram', tg), plat('slack', 'Slack', sl)] })
    }
    // 28 onboarding (Own decision shapes, verified against the pinned engine in Task 11). In-memory only.
    if (p === '/api/providers/oauth' && m === 'GET') return json(res, 200, { providers: [{ slug: 'nous', name: 'Nous Portal' }] })
    if (p === '/api/providers/validate' && m === 'POST') {
      const b = await readBody(req)
      const key = String(b.api_key ?? '').trim()
      if (!key || key === 'bad') return json(res, 200, { ok: false, reason: 'invalid_key' })
      if (key === 'nocredit') return json(res, 200, { ok: false, reason: 'insufficient_credit' })
      return json(res, 200, { ok: true })
    }
    if (p === '/api/model/recommended-default' && m === 'GET') {
      const prov = admin.providers.find((x) => x.slug === (q.get('provider') || admin.model.provider))
      const model = { anthropic: 'claude-sonnet-5-5', openai: 'gpt-5.5', openrouter: 'anthropic/claude-sonnet-5.5' }[prov?.slug ?? q.get('provider')] ?? prov?.models[0] ?? 'claude-sonnet-5-5'
      return json(res, 200, { model })
    }
    if (p === '/api/env' && m === 'PUT') {
      const b = await readBody(req)
      if (!/^[A-Z_][A-Z0-9_]*$/.test(String(b.key ?? ''))) return json(res, 400, { detail: 'invalid key name' })
      // The value is never kept or echoed: only that it was set.
      ;(admin.envSet ??= new Set()).add(`${b.profile || 'default'}:${b.key}`)
      return json(res, 200, { ok: true })
    }
    if (p === '/api/env' && m === 'GET') {
      const n = { default: 4, vesper: 1, basil: 2, abby: 1 }[q.get('profile') || 'default'] ?? 0
      return json(res, 200, Object.fromEntries(Array.from({ length: n }, (_, i) => ['KEY_' + i, { is_set: true, redacted_value: '••••', description: '', category: 'tool', is_password: true }])))
    }

    // profiles
    if (p === '/api/profiles') return json(res, 200, { profiles })
    if (p === '/api/profiles/active') return json(res, 200, { active: 'default', current: 'default' })

    // sessions
    if (p === '/api/sessions') return json(res, 200, sessionRows(q))
    if (p === '/api/sessions/search') {
      const needle = (q.get('q') ?? '').toLowerCase()
      const results = []
      if (needle) {
        const prof = q.get('profile')
        for (const s of sessions) {
          if (prof && prof !== 'all' && s.profile !== prof) continue
          for (const msg of messages[s.id] ?? []) {
            const text = typeof msg.content === 'string' ? msg.content : ''
            const i = text.toLowerCase().indexOf(needle)
            if (i >= 0) {
              results.push({
                session_id: s.id,
                snippet: text.slice(Math.max(0, i - 30), i + 60),
                role: msg.role,
                source: s.source,
                session_started: s.started_at,
                last_active: s.last_active,
                title: s.title
              })
              break
            }
          }
        }
      }
      return json(res, 200, { results: results.slice(0, Number(q.get('limit') ?? 20)) })
    }
    const sm = p.match(/^\/api\/sessions\/([^/]+)(\/messages)?$/)
    if (sm) {
      const s = sessions.find((x) => x.id === decodeURIComponent(sm[1]))
      // Each bot has its own sessions, as in the engine: another bot does not find it.
      const prof = q.get('profile')
      if (!s || (prof && prof !== 'all' && prof !== 'current' && prof !== s.profile)) return json(res, 404, { detail: 'session not found' })
      if (!sm[2]) return json(res, 200, s)
      const list = [...(messages[s.id] ?? [])]
      const offset = Number(q.get('offset') ?? 0)
      const limit = Math.min(Number(q.get('limit') ?? 500), 500)
      // Like the real store: order=latest pages back from the newest, but every page is chronological.
      const page = q.get('order') === 'latest'
        ? list.slice().reverse().slice(offset, offset + limit).reverse()
        : list.slice(offset, offset + limit)
      return json(res, 200, {
        session_id: s.id,
        profile: s.profile,
        messages: page,
        pagination: { total: list.length, offset, limit, returned: page.length }
      })
    }

    json(res, 404, { detail: 'not found' })
  })

  // ---------- websockets ----------
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url ?? '/', 'http://mock')
    const ticket = u.searchParams.get('ticket')
    const exp = ticket ? tickets.get(ticket) : undefined
    if (ticket) tickets.delete(ticket)
    const ok = exp !== undefined && exp > Date.now()
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!ok) return ws.close(4401, 'bad ticket')
      if (u.pathname === `${K}/events`) return onEvents(ws, u)
      if (u.pathname === '/api/ws') return onChat(ws)
      ws.close(1008, 'unknown path')
    })
  })

  function onEvents(ws, u) {
    const board = u.searchParams.get('board') ?? 'product'
    if (!boards[board]) return ws.close(1008, 'unknown board')
    const since = u.searchParams.get('since')
    const s = { board, ws, cursor: since === null ? latestEventId(board) : Number(since) }
    subs.add(s)
    ws.on('close', () => subs.delete(s))
    ws.on('error', () => {})
    flush(s)
  }

  function onChat(ws) {
    const runtime = new Map() // runtime id -> { stored, profile, turn, persisted, titled }
    const waiting = new Map() // srq id -> resolve
    let srq = 0
    const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o))
    const ev = (type, session_id, payload) => send({ method: 'event', params: { type, session_id, payload } })
    const later = (ms, fn) => {
      const t = setTimeout(() => {
        timers.delete(t)
        fn()
      }, ms)
      timers.add(t)
      return t
    }
    const ok = (id, result) => send({ jsonrpc: '2.0', id, result })
    const err = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, data } })
    const toWire = (m) =>
      m.role === 'tool'
        ? { role: 'tool', name: m.tool_name, context: String(m.content ?? '').slice(0, 80), tool_call_id: m.tool_call_id }
        : { role: m.role, text: m.display_content ?? m.content ?? '', timestamp: m.timestamp, row_id: m.id, reasoning: m.reasoning ?? undefined }

    send({ method: 'event', params: { type: 'gateway.ready', session_id: null, payload: { replay_epoch: 1 } } })

    const stopTurn = (r, interrupt) => {
      if (!r.turn) return
      r.turn[interrupt ? 'interrupt' : 'cancel']()
    }
    ws.on('error', () => {})
    ws.on('close', () => {
      for (const r of runtime.values()) stopTurn(r, false)
    })
    ws.on('message', (data) => {
      for (const line of data.toString().split('\n')) {
        if (!line.trim()) continue
        let f
        try {
          f = JSON.parse(line)
        } catch {
          continue
        }
        if (f.method === undefined && f.id !== undefined && waiting.has(f.id)) {
          waiting.get(f.id)(f.result ?? null)
          waiting.delete(f.id)
          continue
        }
        handle(f)
      }
    })

    function handle(f) {
      const { id, method, params = {} } = f
      switch (method) {
        case 'client.capabilities':
        case 'gateway.ping':
          return ok(id, { ok: true })
        case 'profiles.get_asset': {
          const data = assets.get(`${params.name}:${params.asset}`)
          return ok(id, data ? { found: true, data } : { found: false })
        }
        case 'profiles.set_asset': {
          if (params.clear) assets.delete(`${params.name}:${params.asset}`)
          else assets.set(`${params.name}:${params.asset}`, String(params.data ?? ''))
          return ok(id, { ok: true })
        }
        case 'session.create': {
          const rid = randomBytes(4).toString('hex')
          const stored = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}_${randomBytes(3).toString('hex')}_new`
          runtime.set(rid, { stored, profile: params.profile ?? 'default', persisted: false, titled: false })
          return ok(id, { session_id: rid, stored_session_id: stored, info: { profile: params.profile ?? 'default' } })
        }
        case 'session.resume': {
          const s = sessions.find((x) => x.id === params.session_id)
          if (!s) return err(id, 4007, 'session not found')
          if (s.source === 'kanban') return err(id, 4132, 'kanban worker session')
          const rid = randomBytes(4).toString('hex')
          runtime.set(rid, { stored: s.id, profile: s.profile, persisted: true, titled: true })
          const msgs = params.omit_messages ? [] : (messages[s.id] ?? []).filter((m) => m.display_kind !== 'hidden').map(toWire)
          return ok(id, { session_id: rid, session_key: s.id, messages: msgs, running: false, status: 'idle', inflight: null, pending_approval: null, open_requests: [] })
        }
        case 'session.events.since':
          return ok(id, { events: [], truncated: false })
        case 'session.interrupt': {
          const r = runtime.get(params.session_id)
          if (!r?.turn) return ok(id, { status: 'not_interrupted', interrupted: false })
          stopTurn(r, true)
          return ok(id, { status: 'interrupted' })
        }
        case 'file.attach':
        case 'image.attach': {
          const r = runtime.get(params.session_id)
          if (!r) return err(id, 4007, 'session not found')
          const path = String(params.path ?? '')
          if (!path) return err(id, 4015, 'path required')
          lastAttach.set(r.stored, [...(lastAttach.get(r.stored) ?? []), path])
          return ok(id, { attached: true, name: path.split('/').pop(), path, ref_path: path, ref_text: `@file:${path}`, uploaded: true })
        }
        case 'prompt.submit': {
          const r = runtime.get(params.session_id)
          if (!r) return err(id, 4007, 'session not found')
          const text = String(params.text ?? '')
          if (/taken/i.test(text)) return err(id, 4090, 'session not owned', { reason: 'SESSION_NOT_OWNED' })
          // Like tui_gateway/methods_prompt.py _submit_to_ledger_owner: queued in the gateway owner's FIFO.
          if (/forward/i.test(text)) return ok(id, { status: 'queued', admission_id: `adm-${randomBytes(3).toString('hex')}`, forwarded: true })
          if (r.turn) return err(id, 4090, 'busy', { reason: 'MAX_CONCURRENT_SESSIONS' })
          ok(id, { status: 'streaming' })
          runTurn(params.session_id, r, text)
          return
        }
        default:
          return err(id, -32601, `method not found: ${method}`)
      }
    }

    function persist(rid, r, text) {
      const t = nowS()
      if (!r.persisted) {
        r.persisted = true
        sessions.unshift({
          id: r.stored, source: 'gui', title: null, preview: text.slice(0, 80), model: 'claude-opus-5-5',
          started_at: t, ended_at: null, last_active: t, message_count: 0, tool_call_count: 0, cwd: '/Users/mock/DEV',
          parent_session_id: null, _lineage_root_id: r.stored, is_active: false, profile: r.profile, archived: false, pinned: false
        })
        messages[r.stored] = []
      }
      const row = sessions.find((s) => s.id === r.stored)
      messages[r.stored] ??= []
      const list = messages[r.stored]
      const add = (role, extra = {}) => {
        const id = list.length + 1
        list.push({
          id, session_id: r.stored, role, content: extra.content ?? null, tool_call_id: extra.tool_call_id ?? null,
          tool_calls: extra.tool_calls ?? null, tool_name: extra.tool_name ?? null, timestamp: nowS(),
          finish_reason: extra.finish_reason ?? null, reasoning: extra.reasoning ?? null, display_kind: 'normal',
          display_content: null, display_metadata: null, message_uid: `${r.stored}-${id}`
        })
        row.message_count = list.length
        row.last_active = nowS()
      }
      return { add, row }
    }

    function runTurn(rid, r, text) {
      let cancelled = false
      let interrupted = false
      const turn = {
        pending: null,
        cancel: () => {
          cancelled = true
          turn.pending?.resolve(null)
        },
        interrupt: () => {
          interrupted = true
          const p = turn.pending
          if (p) {
            turn.pending = null
            waiting.delete(p.sid)
            send({ method: 'event', params: { type: 'request.cancel', session_id: rid, payload: { id: p.sid, method: p.method, reason: 'interrupted' } } })
            // a broadcast on the real server (session_lifecycle.py): no params.session_id, the runtime id in the payload
            ev('approval.cancelled', '', {
              session_id: rid, stored_session_id: r.stored, reason: 'interrupted', cancelled_count: 1, request_ids: [p.requestId]
            })
            p.resolve(null)
          }
        }
      }
      r.turn = turn
      const { add, row } = persist(rid, r, text)
      add('user', { content: text })
      if (!r.titled) {
        r.titled = true
        row.title = text.length > 40 ? `${text.slice(0, 40)}…` : text
        ev('session.title', rid, { title: row.title })
      }
      const wait = (ms) => new Promise((res) => later(ms, res))
      const ask = (method, params) => {
        const sid = `srq-${++srq}`
        const requestId = `req-${srq}`
        return new Promise((resolve) => {
          turn.pending = { sid, method, requestId, resolve }
          waiting.set(sid, (v) => {
            turn.pending = null
            resolve(v)
          })
          send({ id: sid, method, params: { session_id: rid, request_id: requestId, ...params } })
        })
      }
      let out = ''
      // Text streamed since the last tool call: the content of the next persisted assistant row.
      let seg = ''
      let segment = 0
      const turnId = `turn-${randomBytes(3).toString('hex')}`
      const rows = []
      const reasoningParts = []
      // Persisted like the real agent: one assistant row per tool call (its commentary as content),
      // the tool row, then the final assistant row with the last segment's text.
      const finish = (status, finalText, extra = {}) => {
        r.turn = undefined
        const reasoning = reasoningParts.join('') || null
        if (reasoningParts.length || rows.length || seg) {
          rows.forEach((x, i) => {
            add('assistant', { content: x.text || null, tool_calls: [x.call], reasoning: i === 0 ? reasoning : null })
            add('tool', { tool_call_id: x.call.id, tool_name: x.call.function.name, content: x.result })
          })
          add('assistant', { content: seg, finish_reason: status === 'complete' ? 'stop' : status, reasoning: rows.length ? null : reasoning })
        }
        ev('message.complete', rid, { text: finalText, status, usage: { input_tokens: 120, output_tokens: 48 }, ...extra })
      }
      const stream = async (words) => {
        for (const w of words) {
          if (cancelled || interrupted) return false
          await wait(chatStepMs)
          out += w
          seg += w
          ev('message.delta', rid, { text: w })
        }
        return true
      }
      const tool = async (name, args, resultObj, summary) => {
        const toolId = `tool-${randomBytes(3).toString('hex')}`
        const text = seg
        seg = ''
        ev('tool.start', rid, { tool_id: toolId, name, args, context: summary })
        await wait(chatStepMs * 3)
        if (cancelled) return
        const result = JSON.stringify(resultObj)
        ev('tool.complete', rid, { tool_id: toolId, name, result, summary, duration_s: 0.4 })
        rows.push({ text, call: { id: toolId, type: 'function', function: { name, arguments: JSON.stringify(args) } }, result })
      }
      const end = () => {
        if (cancelled) return
        finish('interrupted', out)
      }
      ;(async () => {
        ev('message.start', rid, {})
        if (!(await stream(['OK, ', 'looking at', 'a ', 'your request.']))) return end()
        if (/think/i.test(text)) {
          for (const c of ['I think through', 'the steps,', 'then ', 'I sum up.']) {
            if (cancelled || interrupted) return end()
            await wait(chatStepMs)
            reasoningParts.push(c)
            ev('reasoning.delta', rid, { text: c })
          }
          ev('reasoning.available', rid, { text: reasoningParts.join('') })
        }
        if (/approv/i.test(text)) {
          const res = await ask('approval', {
            command: 'rm -rf ./tmp/cache',
            description: 'Delete the cache folder',
            choices: ['once', 'session', 'always', 'deny'],
            tool_name: 'terminal'
          })
          if (cancelled) return
          if (interrupted) return end()
          if (!res || res.choice === 'deny') {
            const t = 'I did not run the operation because you denied it.'
            out += t
            seg += t
            ev('message.delta', rid, { text: t })
            return finish('complete', out)
          }
        }
        if (/ask me/i.test(text)) {
          const res = await ask('clarify', {
            questions: [{ qid: 'q1', question: 'Which version should I choose?', choices: ['Version A', 'Version B'], multi_select: false }]
          })
          if (cancelled) return
          if (interrupted) return end()
          const a = res?.answers?.q1
          const t = a ? `I decide for ${a}. ` : 'You skipped the question, I go with the default.'
          if (!(await stream([t]))) return end()
        }
        if (/password/i.test(text)) {
          const res = await ask('sudo', { prompt: 'Sudo password needed' })
          if (cancelled) return
          if (interrupted) return end()
          if (!(await stream([res?.value ? 'I got the password.' : 'I go on without the password.']))) return end()
        }
        if (/media/i.test(text)) {
          // Chat media demo: MEDIA: tags (images, a video) and a plain path list, files under NISSO_MOCK_MEDIA_DIR.
          const dir = process.env.NISSO_MOCK_MEDIA_DIR || '/tmp/nisso-mock-media'
          const t = `The creatives are ready:\n\nMEDIA:${dir}/A-feed.png\nMEDIA:${dir}/B-story.png\nMEDIA:${dir}/promo.mp4\n\nPaths:\n\n- ${dir}/A-feed.png\n- ${dir}/B-story.png\n`
          if (!(await stream([t]))) return end()
        }
        if (/screen/i.test(text)) {
          // Screen tab demo: finished computer_use steps with a picture, then one step that stays open
          // (a running step; with "screen request" it waits for an approval first). Interrupt ends the turn.
          const shot = { ok: true, image_path: '/Users/mock/.hermes/screens/shot-1.png' }
          await tool('computer_use', { action: 'focus_app', app: 'Preview' }, { ok: true }, 'focus Preview')
          await tool('computer_use', { action: 'capture', app: 'Preview' }, shot, 'capture')
          await tool('computer_use', { action: 'set_value', element: 4, value: '1080' }, { ok: true }, 'set_value')
          const toolId = `tool-${randomBytes(3).toString('hex')}`
          ev('tool.start', rid, { tool_id: toolId, name: 'computer_use', args: { action: 'click', element: 7 }, context: 'click element #7' })
          if (/screen request/i.test(text)) {
            const res = await ask('approval', {
              command: 'computer_use: click element #7',
              description: 'Allow computer_use to perform `click`?',
              choices: ['once', 'session', 'always', 'deny'],
              tool_name: 'computer_use'
            })
            if (cancelled) return
            if (interrupted || !res || res.choice === 'deny') return end()
            ev('tool.complete', rid, { tool_id: toolId, name: 'computer_use', result: JSON.stringify(shot), summary: 'click', duration_s: 0.4 })
            return finish('complete', out)
          }
          while (!cancelled && !interrupted) await wait(200)
          return end()
        }
        await tool('read_file', { path: '~/Documents/Nisso/report-w47.md' }, { text: '# W47 report\nVisitors: 4,210' }, 'report-w47.md read')
        if (cancelled) return
        if (/meanwhile/i.test(text)) {
          // Like tui_gateway/prompt_turn.py: the commentary streams as deltas first, then the
          // interim seal carries the same text with already_streamed:true.
          const t = 'Meanwhile I check the other file too…'
          if (!(await stream([t]))) return end()
          ev('message.interim', rid, { text: t, already_streamed: true, turn_id: turnId, segment: ++segment })
          await tool('grep', { pattern: 'visitors', path: '~/Documents/Nisso' }, { matches: 3 }, '3 result')
          if (cancelled) return
        }
        if (/error/i.test(text)) {
          ev('error', rid, { message: 'Mock error: the operation failed' })
          return finish('error', out, { error: 'Mock error: the operation failed' })
        }
        if (!(await stream(['The ', 'W47 ', 'report ', 'says ', 'the number ', 'of visitors ', 'was ', '4,210.']))) return end()
        finish('complete', out)
      })().catch(() => {
        r.turn = undefined
      })
    }
  }

  // ---------- timed event ----------
  if (emitReviewAfter > 0) {
    const t = setTimeout(() => {
      const task = {
        ...boards.product.tasks[0],
        id: `t_new${seq}`,
        title: 'Draft of a new article: Christmas gift ideas',
        assignee: 'mira',
        status: 'review',
        latest_summary: 'The draft is ready, it waits for a look.',
        comments_list: [],
        comment_count: 0
      }
      boards.product.tasks.push(task)
      emit('product', task.id, 'review_requested', null)
    }, emitReviewAfter * 1000)
    timers.add(t)
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const actualPort = server.address().port
  return {
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    /** Paths staged via file.attach for a stored session (test hook). */
    lastAttachments: (stored) => lastAttach.get(stored) ?? [],
    close: async () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
      for (const c of wss.clients) c.terminate()
      wss.close()
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    }
  }
}

/**
 * Puts the projects of the fixtures into a dev userData (`nisso-projects.json`), where the app keeps them. A file that
 * is there is never overwritten. Returns what was done.
 */
export function writeProjects(userData) {
  if (!userData) throw new Error('--projects-into needs the dev userData folder')
  const file = join(userData, 'nisso-projects.json')
  if (existsSync(file)) return `${file} is there already, left as it is`
  mkdirSync(userData, { recursive: true })
  writeFileSync(file, JSON.stringify(makeProjects(), null, 2), { mode: 0o600 })
  return `written to ${file}`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 ? Number(process.argv[i + 1]) : dflt
  }
  const m = await startMock({ port: arg('port', 9799), emitReviewAfter: arg('emit-review-after', 0) })
  const i = process.argv.indexOf('--projects-into')
  if (i >= 0) console.log(`[mock-engine] projects: ${writeProjects(process.argv[i + 1])}`)
  console.log(`[mock-engine] listening on ${m.url}`)
  const stop = () => void m.close().then(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
