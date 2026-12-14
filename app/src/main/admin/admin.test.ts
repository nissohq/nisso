// @vitest-environment node
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { resetCurrentEngineForTests, setCurrentEngine } from '../engine/current'
import type { Engine } from '../engine/types'
import { isolateHome } from '../engine/fixtures'
import { AuthRequiredError, ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError } from '../engine-api/http'
import { AdminError, createAdmin } from './admin'
import { CLAUDE_SUBSCRIPTION_PROVIDER, adminErrorDetail, adminErrorText } from '../../shared/admin'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Share } from '../../shared/sharing'
import { setShareLookup } from '../share-lock'

type Call = { method: string; path: string; body?: unknown; query?: Record<string, unknown> }

const GRAPH = {
  nodes: [
    { id: 'research', label: 'research', kind: 'skill', timestamp: 10, category: 'research', useCount: 2, state: 'active', createdBy: 'agent', pinned: true },
    { id: 'memory:memory:0:abc123', label: 'Anna wants the answer in English', kind: 'memory', memorySource: 'memory', timestamp: 1700000000, category: 'memory', useCount: 0, state: 'active', createdBy: 'memory', pinned: false },
    { id: 'memory:profile:1:def', label: 'Lives in Lisbon', kind: 'memory', memorySource: 'profile', timestamp: null, category: 'memory', useCount: 0, state: 'active', createdBy: 'memory', pinned: false }
  ],
  edges: [],
  clusters: [],
  memory: [],
  stats: {}
}

/** A fake EngineHttp that logs every call and answers like the real server. */
function fakeHttp(over: Partial<Record<string, (c: Call) => unknown>> = {}) {
  const calls: Call[] = []
  const answer = (c: Call): unknown => {
    const key = `${c.method} ${c.path}`
    if (over[key]) return over[key]!(c)
    if (key === 'GET /api/skills') return [{ name: 'research', description: 'd', category: 'research', enabled: true, locked: false, usage: 3, provenance: 'agent' }]
    if (key === 'GET /api/skills/content') return { name: 'research', content: '# K', path: '/x/SKILL.md' }
    if (key === 'GET /api/mcp/servers') return { servers: [{ name: 'gh', transport: 'stdio', url: null, command: 'gh-mcp', args: [], env: {}, auth: null, enabled: true, tools: null, source: 'config', plugin: null }] }
    if (key === 'GET /api/learning/graph') return GRAPH
    if (key === 'GET /api/learning/node') return { ok: true, kind: 'memory', id: c.query?.id, label: 'L', content: 'C' }
    if (key === 'GET /api/model/info') return { model: 'm1', provider: 'p1', auto_context_length: 100, config_context_length: 0, effective_context_length: 100, capabilities: { supports_tools: true } }
    if (key === 'GET /api/model/options') return { model: 'm1', provider: 'p1', providers: [{ slug: 'p1', name: 'P1', is_current: true, is_user_defined: false, models: ['m1', 'm2'] }] }
    if (key === 'GET /api/profiles') return { profiles: [{ name: 'default', path: '/p', is_default: true, model: 'm1', provider: 'p1', skill_count: 4, description: null, display_name: 'Nisso' }] }
    if (key === 'GET /api/sessions') return { sessions: [{ id: 's1', title: 'T', profile: 'default' }], total: 1 }
    if (c.method === 'GET' && /^\/api\/sessions\/[^/]+\/messages$/.test(c.path)) return { messages: [{ id: 1, role: 'user', content: 'a', timestamp: 1 }, { id: 2, role: 'assistant', content: 'b', timestamp: 2 }] }
    if (key === 'POST /api/chat/file-upload') return { ok: true, path: '/h/uploads/web-1-a.txt', size: 1 }
    if (key === 'GET /api/profiles/nim/soul') return { content: '# Nim', exists: true }
    if (key === 'GET /api/tools/toolsets') return [{ name: 'web', label: 'Web', description: 'd', platform: 'cli', platform_label: 'CLI', enabled: true, available: true, configured: false, tools: ['web_search'] }]
    if (key === 'GET /api/messaging/platforms')
      return { platforms: [{ id: 'telegram', name: 'Telegram', description: 'd', docs_url: 'https://x', enabled: true, configured: true, gateway_running: true, state: 'connected', error_message: null, env_vars: [{ key: 'TELEGRAM_BOT_TOKEN', required: true, is_set: true, redacted_value: '12…ab', value: null, prompt: 'Bot token', description: '', help: '', url: null, is_password: true, is_list: false, advanced: false }] }] }
    if (key === 'GET /api/env') return { OPENAI_API_KEY: { is_set: true, redacted_value: 'sk-…x', description: 'OpenAI', url: null, category: 'provider', is_password: true, custom: false, advanced: false, channel_managed: false, provider_label: 'OpenAI' }, TELEGRAM_BOT_TOKEN: { is_set: true, channel_managed: true } }
    if (c.method !== 'GET') return { ok: true }
    throw new Error('no route ' + key)
  }
  const get = vi.fn(async (path: string, query?: Record<string, unknown>) => {
    const c = { method: 'GET', path, query }
    calls.push(c)
    return answer(c)
  })
  const send = vi.fn(async (method: string, path: string, body?: unknown, query?: Record<string, unknown>) => {
    const c = { method, path, body, query }
    calls.push(c)
    return answer(c)
  })
  return { http: { get, send } as never, calls }
}

// Wired, with no shares, unless a test sets its own.
beforeEach(() => setShareLookup(() => []))

describe('EngineAdmin', () => {
  it('each call hits the documented endpoint with profile', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    const P = 'nim'
    const last = () => calls.at(-1)!

    expect(await a.skills(P)).toEqual([{ name: 'research', description: 'd', category: 'research', enabled: true, locked: false, usage: 3, provenance: 'agent' }])
    expect(last()).toMatchObject({ method: 'GET', path: '/api/skills', query: { profile: P } })
    expect(await a.skillContent('research', P)).toEqual({ name: 'research', content: '# K', path: '/x/SKILL.md' })
    expect(last()).toMatchObject({ method: 'GET', path: '/api/skills/content', query: { name: 'research', profile: P } })
    await a.setSkillEnabled('research', false, P)
    expect(last()).toEqual({ method: 'PUT', path: '/api/skills/toggle', body: { name: 'research', enabled: false }, query: { profile: P } })
    await a.saveSkillContent('research', '# new', P, '# K')
    // Re-read first (optimistic check), then the PUT.
    expect(calls.at(-2)).toMatchObject({ method: 'GET', path: '/api/skills/content', query: { name: 'research', profile: P } })
    expect(last()).toEqual({ method: 'PUT', path: '/api/skills/content', body: { name: 'research', content: '# new' }, query: { profile: P } })

    expect(await a.mcpServers(P)).toEqual([{ name: 'gh', transport: 'stdio', url: null, command: 'gh-mcp', enabled: true, tools: null, source: 'config', plugin: null }])
    expect(last()).toMatchObject({ method: 'GET', path: '/api/mcp/servers', query: { profile: P } })
    await a.setMcpEnabled('gh tools/x', true, P)
    expect(last()).toEqual({ method: 'PUT', path: '/api/mcp/servers/gh%20tools%2Fx/enabled', body: { enabled: true }, query: { profile: P } })

    await a.memoryEntries(P)
    expect(last()).toMatchObject({ method: 'GET', path: '/api/learning/graph', query: { profile: P } })
    expect(await a.memoryEntry('memory:memory:0:abc123', P)).toEqual({ id: 'memory:memory:0:abc123', label: 'L', content: 'C' })
    expect(last()).toMatchObject({ method: 'GET', path: '/api/learning/node', query: { id: 'memory:memory:0:abc123', profile: P } })
    await a.saveMemory('memory:memory:0:abc123', 'new text', P)
    expect(last()).toEqual({ method: 'PUT', path: '/api/learning/node', body: { id: 'memory:memory:0:abc123', content: 'new text' }, query: { profile: P } })
    await a.deleteMemory('memory:memory:0:abc123', P)
    expect(last()).toEqual({ method: 'DELETE', path: '/api/learning/node', body: { id: 'memory:memory:0:abc123' }, query: { profile: P } })

    expect(await a.modelInfo(P)).toEqual({ model: 'm1', provider: 'p1', effectiveContextLength: 100, capabilities: { supports_tools: true }, effort: '' })
    expect(last()).toMatchObject({ method: 'GET', path: '/api/model/info', query: { profile: P } })
    expect(await a.modelOptions(P)).toEqual({ model: 'm1', provider: 'p1', providers: [{ slug: 'p1', name: 'P1', isCurrent: true, models: ['m1', 'm2'], usage: [] }] })
    expect(last()).toMatchObject({ method: 'GET', path: '/api/model/options', query: { profile: P } })
    expect(await a.setModel('p1', 'm2', false, P)).toEqual({ ok: true })
    expect(last()).toEqual({ method: 'POST', path: '/api/model/set', body: { scope: 'main', provider: 'p1', model: 'm2' }, query: { profile: P } })
    await a.setModel('p1', 'm2', true, P)
    expect(last().body).toEqual({ scope: 'main', provider: 'p1', model: 'm2', confirm_expensive_model: true })

    // The real /api/profiles takes no profile: it lists every profile.
    expect(await a.profiles()).toEqual([{ name: 'default', displayName: 'Nisso', isDefault: true, model: 'm1', provider: 'p1', skillCount: 4, description: null, gatewayRunning: false, hasAlias: false }])
    expect(last()).toMatchObject({ method: 'GET', path: '/api/profiles' })

    // Default profile when none is given.
    await a.skills()
    expect(last().query).toEqual({ profile: 'default' })
  })

  it('recentArtifactsSource lists interactive sessions and their latest 200 rows, chronological', async () => {
    const { http, calls } = fakeHttp({
      'GET /api/sessions': () => ({ sessions: [{ id: 's1', title: 'First', profile: 'nim' }, { id: 's 2', title: null }] }),
      'GET /api/sessions/s%202/messages': () => {
        throw new EngineHttpError(404, '{"detail":"Session not found"}')
      }
    })
    const out = await createAdmin(http).recentArtifactsSource(undefined, 'nim')
    expect(calls[0]).toEqual({
      method: 'GET',
      path: '/api/sessions',
      query: { profile: 'nim', order: 'recent', archived: 'exclude', limit: 10, exclude_sources: 'cron,cron_output,kanban,subagent,oneshot' }
    })
    expect(calls[1]).toEqual({
      method: 'GET',
      path: '/api/sessions/s1/messages',
      query: { profile: 'nim', order: 'latest', limit: 200, include_compacted: false, inline_images: false }
    })
    // A session whose transcript fails with an HTTP error is skipped, not the whole list.
    expect(out).toEqual([
      { session: { id: 's1', title: 'First', profile: 'nim' }, rows: [{ id: 1, role: 'user', content: 'a', timestamp: 1 }, { id: 2, role: 'assistant', content: 'b', timestamp: 2 }] }
    ])
  })

  it('recentArtifactsSource rethrows auth and unreachable errors from a transcript', async () => {
    for (const err of [new AuthRequiredError(), new ServerUnreachableError()]) {
      const { http } = fakeHttp({
        'GET /api/sessions/s1/messages': () => {
          throw err
        }
      })
      await expect(createAdmin(http).recentArtifactsSource()).rejects.toBe(err)
    }
  })

  it('setMcpEnabled maps 409 to AdminError plugin', async () => {
    const { http } = fakeHttp({
      'PUT /api/mcp/servers/kanban/enabled': () => {
        throw new EngineHttpError(409, '{"detail":"Server \'kanban\' is provided by plugin \'kanban\' and cannot be modified"}')
      },
      'PUT /api/mcp/servers/missing/enabled': () => {
        throw new EngineHttpError(404, '{"detail":"Server \'missing\' not found"}')
      }
    })
    const a = createAdmin(http)
    const e = await a.setMcpEnabled('kanban', false).catch((x) => x)
    expect(e).toBeInstanceOf(AdminError)
    expect(e.code).toBe('plugin')
    expect(e.message).toMatch(/^\[plugin\] .*plugin/)
    const nf = await a.setMcpEnabled('missing', false).catch((x) => x)
    expect(nf).toBeInstanceOf(AdminError)
    expect(nf.code).toBe('notfound')
  })

  it('other http errors become AdminError http with the server detail', async () => {
    const { http } = fakeHttp({
      'PUT /api/skills/content': () => {
        throw new EngineHttpError(400, '{"detail":"Content too long"}')
      }
    })
    const e = await createAdmin(http).saveSkillContent('k', 'x', undefined, '# K').catch((x) => x)
    expect(e).toBeInstanceOf(AdminError)
    expect(e.code).toBe('http')
    expect(e.message).toContain('Content too long')
    expect(e.message.startsWith('[http] ')).toBe(true)
  })

  it('saveSkillContent PUTs when the server copy still matches base', async () => {
    const { http, calls } = fakeHttp()
    await createAdmin(http).saveSkillContent('research', '# new', 'nim', '# K')
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/skills/content', 'PUT /api/skills/content'])
  })

  it('saveSkillContent throws conflict and makes no PUT when the skill changed meanwhile', async () => {
    const { http, calls } = fakeHttp()
    const e = await createAdmin(http).saveSkillContent('research', '# new', 'nim', '# old one that the editor loaded').catch((x) => x)
    expect(e).toBeInstanceOf(AdminError)
    expect(e.code).toBe('conflict')
    expect(e.message).toBe('[conflict] ⟦admin.skillChanged⟧{}')
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('memoryEntries filters kind memory', async () => {
    const { http } = fakeHttp()
    expect(await createAdmin(http).memoryEntries()).toEqual([
      { id: 'memory:memory:0:abc123', label: 'Anna wants the answer in English', source: 'memory', timestamp: 1700000000, pinned: false },
      { id: 'memory:profile:1:def', label: 'Lives in Lisbon', source: 'profile', timestamp: null, pinned: false }
    ])
  })

  it('mcp tools is the real filter dict {include?, exclude?, resources?, prompts?}', async () => {
    const rows = [
      { name: 'a', tools: null },
      { name: 'b', tools: { include: ['search', 'fetch'] } },
      { name: 'c', tools: { exclude: ['delete_*'] } },
      { name: 'd', tools: { include: [], exclude: ['x'] } },
      { name: 'e', tools: { resources: false, prompts: false } },
      { name: 'f', tools: { include: 'only_one' } },
      { name: 'g', tools: { exclude: [] } },
      { name: 'h', tools: ['legacy'] }
    ]
    const { http } = fakeHttp({ 'GET /api/mcp/servers': () => ({ servers: rows.map((r) => ({ transport: 'stdio', enabled: true, source: 'config', ...r })) }) })
    const tools = (await createAdmin(http).mcpServers()).map((s) => s.tools)
    expect(tools).toEqual([
      null,
      { include: ['search', 'fetch'], exclude: [] },
      { include: null, exclude: ['delete_*'] },
      { include: [], exclude: ['x'] },
      null,
      { include: ['only_one'], exclude: [] },
      null,
      null
    ])
  })

  it('memory writes refuse non-memory node ids (a skill id would archive the skill)', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    for (const p of [
      a.deleteMemory('research'),
      a.saveMemory('research', 'x'),
      a.memoryEntry('research'),
      a.deleteMemory('memory:other:0:abc'),
      a.deleteMemory('memory:memory:0:XYZ'),
      a.deleteMemory('memory:memory:0:abc:def'),
      // Writes need the fingerprint: an index-only id would hit whatever now sits at that index.
      a.deleteMemory('memory:memory:0'),
      a.saveMemory('memory:memory:0', 'x'),
      a.deleteMemory('memory:memory:0:abc'),
      a.saveMemory('memory:profile:1:12345', 'x')
    ]) {
      const e = await p.catch((x) => x)
      expect(e).toBeInstanceOf(AdminError)
      expect(e.code).toBe('notfound')
    }
    expect(calls).toEqual([])
    // Reads stay lenient.
    await a.memoryEntry('memory:memory:0')
    await a.memoryEntry('memory:memory:0:abc')
    expect(calls).toHaveLength(2)
  })

  it('setModel returns confirmRequired with message', async () => {
    const { http } = fakeHttp({
      'POST /api/model/set': (c) =>
        (c.body as { confirm_expensive_model?: boolean }).confirm_expensive_model
          ? { ok: true, scope: 'main', provider: 'p1', model: 'expensive' }
          : { ok: false, scope: 'main', provider: 'p1', model: 'expensive', confirm_required: true, confirm_message: 'This model is expensive.' }
    })
    const a = createAdmin(http)
    expect(await a.setModel('p1', 'expensive')).toEqual({ confirmRequired: true, message: 'This model is expensive.' })
    expect(await a.setModel('p1', 'expensive', true)).toEqual({ ok: true })
  })

  it('setModel: a confirm_required after confirming is an AdminError confirm', async () => {
    const { http } = fakeHttp({
      'POST /api/model/set': () => ({ ok: false, confirm_required: true, confirm_message: 'x' })
    })
    const e = await createAdmin(http).setModel('p1', 'm', true).catch((x) => x)
    expect(e).toBeInstanceOf(AdminError)
    expect(e.code).toBe('confirm')
  })

  const P = 'nim'
  it('adminSetModelEffort posts reasoning_effort to model/set (current provider+model) and writes only the effort to config', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    await a.setModelEffort('high', P)
    const set = calls.find((c) => c.method === 'POST' && c.path === '/api/model/set')
    expect(set).toEqual({ method: 'POST', path: '/api/model/set', body: { scope: 'main', provider: 'p1', model: 'm1', reasoning_effort: 'high' }, query: { profile: P } })
    expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/config')).toEqual({
      method: 'PUT',
      path: '/api/config',
      body: { config: { agent: { reasoning_effort: 'high' } } },
      query: { profile: P }
    })
  })

  it('setModelEffort rejects an unknown level and sends nothing', async () => {
    const { http, calls } = fakeHttp()
    await expect(createAdmin(http).setModelEffort('turbo', P)).rejects.toBeInstanceOf(AdminError)
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  it('modelInfo reads the main effort from config (agent.reasoning_effort), empty when unknown', async () => {
    const a = createAdmin(fakeHttp({ 'GET /api/config': () => ({ agent: { reasoning_effort: 'low' } }) }).http)
    expect((await a.modelInfo(P)).effort).toBe('low')
    expect((await createAdmin(fakeHttp().http).modelInfo(P)).effort).toBe('')
  })

  it("modelOptions shows the app's own name for the Claude subscription, not the plugin's", async () => {
    const name = 'Claude Subscription DirectSDK (Experimental)'
    const http = { get: async () => ({ providers: [{ slug: CLAUDE_SUBSCRIPTION_PROVIDER, name }, { slug: 'x', name: 'X' }] }), send: async () => ({}) }
    const names = (await createAdmin(http as any).modelOptions('default')).providers.map((p) => p.name)
    expect(names).toEqual(['Claude subscription', 'X'])
  })

  it('modelOptions maps subscription usage windows (single account and multi-account pool)', async () => {
    const http = {
      get: vi.fn(async () => ({
        model: 'm', provider: 'anthropic',
        providers: [
          { slug: 'anthropic', name: 'Anthropic', models: [], usage: { windows: [
            { label: 'Current week', used_percent: 42, resets_at: '2026-11-29T22:00:00+00:00', scope: 'account' },
            { label: 'Opus week', used_percent: 130, scope: 'model' },
            { label: 'broken' }
          ] } },
          { slug: 'codex', name: 'Codex', models: [], usage: { windows: [], accounts: [{ windows: [] }, { windows: [{ label: 'Current session', used_percent: 10 }] }] } }
        ]
      })),
      send: vi.fn()
    }
    const o = await createAdmin(http as any).modelOptions('default')
    expect(o.providers[0].usage).toEqual([
      { label: 'Current week', usedPercent: 42, resetsAt: '2026-11-29T22:00:00+00:00', scope: 'account' },
      { label: 'Opus week', usedPercent: 100, resetsAt: null, scope: 'model' }
    ])
    expect(o.providers[1].usage).toEqual([{ label: 'Current session', usedPercent: 10, resetsAt: null, scope: 'account' }])
  })

  it('uploadFile posts one multipart file to file-upload and returns the host path', async () => {
    const { http, calls } = fakeHttp({ 'POST /api/chat/file-upload': () => ({ ok: true, path: '/h/uploads/web-1-a.txt', size: 3 }) })
    const r = await createAdmin(http).uploadFile(new Uint8Array([1, 2, 3]), 'a.txt', P)
    expect(r).toEqual({ path: '/h/uploads/web-1-a.txt', size: 3 })
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/chat/file-upload', query: { profile: P } })
    const fd = calls[0].body as FormData
    expect(fd).toBeInstanceOf(FormData)
    expect((fd.get('file') as File).name).toBe('a.txt')
  })

  it('uploadFile without ok/path is an AdminError', async () => {
    const { http } = fakeHttp({ 'POST /api/chat/file-upload': () => ({ ok: false }) })
    await expect(createAdmin(http).uploadFile(new Uint8Array([1]), 'a.txt', P)).rejects.toBeInstanceOf(AdminError)
  })

  it('no call targets /api/config write or /api/memory/reset', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const args: Record<string, unknown[]> = {
      skillContent: ['research'],
      setSkillEnabled: ['research', true],
      saveSkillContent: ['research', '# x', undefined, '# K'],
      setMcpEnabled: ['gh', false],
      memoryEntry: ['memory:memory:0:abc123'],
      saveMemory: ['memory:memory:0:abc123', 'x'],
      deleteMemory: ['memory:memory:0:abc123'],
      setModel: ['p1', 'm2', true],
      setModelEffort: ['medium'],
      addMcpServer: ['files', { command: 'x' }],
      uploadFile: [new Uint8Array([1]), 'a.txt'],
      soul: ['nim'],
      saveSoul: ['nim', '# x'],
      saveDescription: ['nim', 'researcher'],
      renameProfile: ['nim', 'nim2'],
      setToolset: ['web', true, 'nim'],
      updatePlatform: ['telegram', { enabled: true }, 'nim'],
      testPlatform: ['telegram', 'nim'],
      setEnvKey: ['OPENAI_API_KEY', 'sk', 'nim'],
      deleteEnvKey: ['OPENAI_API_KEY', 'nim'],
      createProfile: [{ name: 'piper' }],
      deleteProfile: ['nim'],
      exportProfile: ['nim', '/tmp/nim.tar.gz'],
      gatewayStart: ['nim'],
      gatewayStop: ['nim', false],
      sessionCount: ['nim']
    }
    const names = Object.keys(a)
    expect(names.length).toBeGreaterThanOrEqual(15)
    for (const name of names) await a[name](...(args[name] ?? []))
    expect(calls.length).toBeGreaterThan(names.length)

    const ALLOWED_WRITES = new Set([
      'PUT /api/skills/toggle',
      'PUT /api/skills/content',
      'PUT /api/mcp/servers/gh/enabled',
      'PUT /api/learning/node',
      'DELETE /api/learning/node',
      'POST /api/model/set',
      'PUT /api/config',
      'POST /api/chat/file-upload',
      'PUT /api/profiles/nim/soul',
      'PUT /api/profiles/nim/description',
      'PATCH /api/profiles/nim',
      'PUT /api/tools/toolsets/web',
      'PUT /api/messaging/platforms/telegram',
      'POST /api/messaging/platforms/telegram/test',
      'PUT /api/env',
      'DELETE /api/env',
      'POST /api/profiles',
      'DELETE /api/profiles/nim',
      'POST /api/profiles/nim/export',
      'POST /api/gateway/start',
      'POST /api/gateway/stop'
    ])
    for (const c of calls) {
      expect(c.path.startsWith('/api/memory/reset')).toBe(false)
      if (c.path.startsWith('/api/config') && c.method !== 'GET') expect([{ config: { agent: { reasoning_effort: 'medium' } } }, { config: { mcp_servers: { files: { command: 'x' } } } }]).toContainEqual(c.body)
      if (c.method !== 'GET') expect(ALLOWED_WRITES.has(`${c.method} ${c.path}`)).toBe(true)
    }
  })

  it('addMcpServer sends the whole entry, headers too, for that profile', async () => {
    const { http, calls } = fakeHttp()
    const server = { url: 'https://x/mcp', headers: { 'X-Any': 'v' }, enabled: false }
    await createAdmin(http).addMcpServer('my.server', server, 'neo')
    expect(calls).toEqual([{ method: 'PUT', path: '/api/config', body: { config: { mcp_servers: { 'my.server': server } } }, query: { profile: 'neo' } }])
    await expect(createAdmin(http).addMcpServer(' ', server, 'neo')).rejects.toBeInstanceOf(AdminError)
    expect(calls).toHaveLength(1)
  })

  it('bot settings: maps toolsets, channels and keys; writes carry the profile', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    expect(await a.soul('nim')).toEqual({ content: '# Nim', exists: true })
    const ts = await a.toolsets('nim')
    expect(ts[0]).toMatchObject({ name: 'web', label: 'Web', enabled: true, configured: false, tools: ['web_search'] })
    const pl = await a.messagingPlatforms('nim')
    expect(pl[0]).toMatchObject({ id: 'telegram', enabled: true, gatewayRunning: true, state: 'connected' })
    expect(pl[0].envVars[0]).toMatchObject({ key: 'TELEGRAM_BOT_TOKEN', isSet: true, isPassword: true, redacted: '12…ab' })
    const keys = await a.envKeys('nim')
    expect(keys.map((k) => k.key)).toEqual(['OPENAI_API_KEY']) // channel-managed keys belong to Messaging
    await a.updatePlatform('telegram', { env: { TELEGRAM_BOT_TOKEN: 't' }, clearEnv: ['X'] }, 'nim')
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { profile: 'nim', env: { TELEGRAM_BOT_TOKEN: 't' }, clear_env: ['X'] }, query: { profile: 'nim' } })
    await a.setEnvKey('A_KEY', 'v', 'nim')
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: '/api/env', body: { key: 'A_KEY', value: 'v', profile: 'nim' } })
    await a.setToolset('web', false, 'nim')
    expect(calls.at(-1)).toMatchObject({ body: { enabled: false, profile: 'nim' }, query: { profile: 'nim' } })
  })

  describe('bot lifecycle (round 24)', () => {
    it('profiles carries gateway_running and has_alias', async () => {
      const { http } = fakeHttp({
        'GET /api/profiles': () => ({ profiles: [{ name: 'nim', gateway_running: true, has_alias: true, display_name: 'Nim' }] })
      })
      expect(await createAdmin(http).profiles()).toEqual([
        { name: 'nim', displayName: 'Nim', isDefault: false, model: null, provider: null, skillCount: 0, description: null, gatewayRunning: true, hasAlias: true }
      ])
    })

    it('createProfile POSTs the body and maps the receipt', async () => {
      const { http, calls } = fakeHttp({
        'POST /api/profiles': () => ({ ok: true, name: 'piper', path: '/h/profiles/piper', model_set: false, model_error: 'no key', warnings: ['w1', 3] })
      })
      const body = { name: 'piper', description: 'PPC. Weekly.', clone_from: 'default', clone_channels: false }
      expect(await createAdmin(http).createProfile(body)).toEqual({ name: 'piper', path: '/h/profiles/piper', modelError: 'no key', warnings: ['w1'] })
      expect(calls.at(-1)).toEqual({ method: 'POST', path: '/api/profiles', body, query: undefined })
    })

    it('createProfile: 400 is an http AdminError with the server text', async () => {
      const { http } = fakeHttp({
        'POST /api/profiles': () => {
          throw new EngineHttpError(400, '{"detail":"Profile \'piper\' already exists"}')
        }
      })
      const e = await createAdmin(http).createProfile({ name: 'piper' }).catch((x) => x)
      expect(e).toBeInstanceOf(AdminError)
      expect(e.message).toMatch(/^\[http\] /)
      expect(adminErrorText(e)).toBe("The engine returned an error (400): Profile 'piper' already exists.")
    })

    it('deleteProfile DELETEs and passes settlement_pending on', async () => {
      const { http, calls } = fakeHttp({
        'DELETE /api/profiles/sage': () => ({ ok: true, settlement_pending: true, retry_command: 'hermes profile settle sage' })
      })
      const a = createAdmin(http)
      expect(await a.deleteProfile('sage')).toEqual({ settlementPending: true, retryCommand: 'hermes profile settle sage' })
      expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/profiles/sage' })
      expect(await a.deleteProfile('nim')).toEqual({ settlementPending: false, retryCommand: null })
    })

    it('deleteProfile, gatewayStop refuse the default profile and an empty name without a call', async () => {
      const { http, calls } = fakeHttp()
      const a = createAdmin(http)
      for (const n of ['default', '', '  ']) {
        await expect(a.deleteProfile(n)).rejects.toBeInstanceOf(AdminError)
        await expect(a.gatewayStop(n, false)).rejects.toBeInstanceOf(AdminError)
      }
      expect(calls).toEqual([])
    })

    it('exportProfile POSTs the output path', async () => {
      const { http, calls } = fakeHttp({ 'POST /api/profiles/nim/export': () => ({ ok: true, archive: '/d/nim.tar.gz' }) })
      expect(await createAdmin(http).exportProfile('nim', '/d/nim.tar.gz')).toEqual({ archive: '/d/nim.tar.gz' })
      expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/profiles/nim/export', body: { output: '/d/nim.tar.gz' } })
    })

    it('gatewayStart: 409 "already serves" = already; any other 409 is a Hungarian refusal with the detail kept apart', async () => {
      const { http, calls } = fakeHttp({
        'POST /api/gateway/start': (c) => {
          if (c.query?.profile === 'mira') throw new EngineHttpError(409, '{"detail":"The default gateway already serves profile \'mira\' as a multiplexer; start it from the default profile instead."}')
          if (c.query?.profile === 'solo') throw new EngineHttpError(409, '{"detail":"Profile \'solo\' does not get a gateway of its own: one host gateway serves every profile."}')
          return { ok: true }
        }
      })
      const a = createAdmin(http)
      expect(await a.gatewayStart('nim')).toEqual({ already: false })
      expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/gateway/start', query: { profile: 'nim' } })
      expect(await a.gatewayStart('mira')).toEqual({ already: true })
      const e = await a.gatewayStart('solo').catch((x) => x)
      expect(e).toBeInstanceOf(AdminError)
      expect(e.code).toBe('refused')
      expect(adminErrorText(e)).toMatch(/^No separate gateway starts for this bot/)
      expect(adminErrorText(e)).not.toContain('does not get')
      expect(adminErrorDetail(e)).toContain('does not get a gateway of its own')
    })

    it('gatewayStop: query carries interrupt; a live-session 409 is a conflict, another 409 a refusal', async () => {
      const { http, calls } = fakeHttp({
        'POST /api/gateway/stop': (c) => {
          if (c.query?.profile === 'solo') throw new EngineHttpError(409, '{"detail":"standalone rescan needed"}')
          if (c.query?.interrupt !== true) throw new EngineHttpError(409, '{"detail":"Refusing to stop the gateway: 1 live session(s) would be interrupted."}')
          return { ok: true }
        }
      })
      const a = createAdmin(http)
      const e = await a.gatewayStop('vesper', false).catch((x) => x)
      expect(e).toBeInstanceOf(AdminError)
      expect(e.code).toBe('conflict')
      expect(adminErrorText(e)).toBe('A live conversation would be cut off.')
      expect(adminErrorDetail(e)).toContain('live session')
      const r = await a.gatewayStop('solo', false).catch((x) => x)
      expect(r.code).toBe('refused')
      expect(adminErrorText(r)).toMatch(/set to its own gateway/)
      await a.gatewayStop('vesper', true)
      expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/gateway/stop', query: { profile: 'vesper', interrupt: true } })
    })

    it('sessionCount reads the total of one profile', async () => {
      const { http, calls } = fakeHttp({ 'GET /api/sessions': () => ({ sessions: [], total: 6 }) })
      expect(await createAdmin(http).sessionCount('sage')).toBe(6)
      expect(calls.at(-1)?.query).toMatchObject({ profile: 'sage', limit: 1 })
    })
  })
})

describe('built-in mode: profile lifecycle through the pinned CLI, never serve (fix wave C1)', () => {
  afterEach(() => resetCurrentEngineForTests())

  function builtinEngine() {
    isolateHome() // the guard's LaunchAgents check follows HOME: never the real one in a test
    const cli = vi.fn(async (_args: string[], _opts?: { cwd?: string; homeShim?: boolean }) => ({ code: 0, stdout: '', stderr: '' }))
    const e = {
      mode: 'builtin',
      owned: true,
      home: () => '/nonexistent-ud/engine/home',
      profileDir: (p: string) => `/nonexistent-ud/engine/home/profiles/${p}`,
      cli
    } as unknown as Engine
    setCurrentEngine(e)
    return cli
  }

  it('create, rename and delete run `hermes profile …` with the home shim; serve gets no profile write', async () => {
    const cli = builtinEngine()
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    const r = await a.createProfile({ name: 'piper', soul: '# P', clone_from: 'default', mirror_credentials: true, share_auth: true })
    expect(r.path).toBe('/nonexistent-ud/engine/home/profiles/piper')
    await a.renameProfile('piper', 'pixie')
    await a.deleteProfile('pixie')
    expect(cli.mock.calls.map(([args, opts]) => [args.slice(0, 3).join(' '), opts?.homeShim])).toEqual([
      ['profile create piper', true],
      ['profile rename piper', true],
      ['profile delete pixie', true]
    ])
    expect(cli.mock.calls[0][0]).toContain('--no-alias')
    const writes = calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)
    expect(writes).toEqual(['PUT /api/profiles/piper/soul'])
  })

  it('the default profile keeps the display-name PATCH (no files move)', async () => {
    const cli = builtinEngine()
    const { http, calls } = fakeHttp()
    await createAdmin(http).renameProfile('default', 'Nisso')
    expect(cli).not.toHaveBeenCalled()
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/profiles/default' })
  })
})

describe('admin and shares', () => {
  const share = { id: '0123456789abcdef', guestId: 'g', sourceProfile: 'kira', profile: 'share-0123456789abcdef', revision: 1, state: 'stopped', reason: null, memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5, guestName: 'Anna' } as Share
  const profiles = ['default', 'kira', 'share-anna', 'share-0123456789abcdef'].map((name) => ({ name, path: '/p', is_default: name === 'default' }))
  afterEach(() => setShareLookup(null))

  it('profiles() hides a share and keeps a bot called share-anna', async () => {
    const { http } = fakeHttp({ 'GET /api/profiles': () => ({ profiles }) })
    expect((await createAdmin(http).profiles()).map((p) => p.name)).toEqual(['default', 'kira', 'share-anna'])
  })

  it('rename and delete of a bot with shares are refused, the others pass', async () => {
    setShareLookup(() => [share])
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    await expect(a.renameProfile('kira', 'kiki')).rejects.toThrow(/sharing\.botShared.*Anna/)
    await expect(a.deleteProfile('kira')).rejects.toThrow(/sharing\.botShared/)
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
    await a.renameProfile('mira', 'mimi')
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/profiles/mira' })
  })

  it('a broken share list refuses rename and delete, and nothing else', async () => {
    setShareLookup(() => {
      throw new LocalizedError('sharing.storeBroken')
    })
    const { http } = fakeHttp({ 'GET /api/profiles': () => ({ profiles }) })
    const a = createAdmin(http)
    await expect(a.renameProfile('kira', 'kiki')).rejects.toThrow(/sharing\.storeBroken/)
    await expect(a.deleteProfile('kira')).rejects.toThrow(/sharing\.storeBroken/)
    expect((await a.profiles()).length).toBe(3)
  })

  it('a rename to a share- name is refused, a rename of a real share profile too, a share profile is deleted as any', async () => {
    const { http, calls } = fakeHttp()
    const a = createAdmin(http)
    await expect(a.renameProfile('kira', 'share-kiki')).rejects.toThrow(/bots\.shareName/)
    await expect(a.renameProfile('share-0123456789abcdef', 'x')).rejects.toThrow(/bots\.noSuchBot/)
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
    setShareLookup(() => {
      throw new LocalizedError('sharing.storeBroken')
    })
    await a.deleteProfile('share-0123456789abcdef')
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/profiles/share-0123456789abcdef' })
  })
})
