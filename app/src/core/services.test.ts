// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultEngineState } from '../main/engine/state'
import type { Engine } from '../main/engine/types'
import { createAppPrefs, Prefs } from '../main/prefs'
import { StateFile } from '../main/state-file'
import type { Host } from './host'
import { fileSecretBox } from './secret-box'
import { createCoreServices } from './services'
import { EventEmitter } from 'node:events'
import type { ChatSocketLike } from '../main/chat/service'
import { botDeleted, setBotWatcher, tellBotRenamed } from './sync/guard'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})

const status: http.RequestListener = (req, res) => {
  if (req.url === '/api/status' || req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ version: '0.0.0-test' }))
  } else {
    res.writeHead(404).end()
  }
}

async function fakeServer(on: http.RequestListener = status): Promise<string> {
  const server = http.createServer(on)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function fakeEngine(base: string, home: string): Engine {
  return {
    mode: 'external',
    owned: false,
    home: () => home,
    profileDir: (p) => join(home, 'profiles', p),
    baseUrl: async () => base,
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:1', bankId: null }),
    status: () => 'running',
    statusDetail: () => null,
    on: () => () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    restartBackend: async () => undefined,
    version: async () => ({ engine: null, hindsight: null }) as never,
    cli: async () => ({ code: 0, stdout: '', stderr: '' })
  }
}

describe('createCoreServices', () => {
  it('builds against a fake host and a fake engine', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const notes: { title: string; body: string }[] = []
    const host: Host = {
      kind: 'server',
      notify: (n) => void notes.push(n),
      secretBox: fileSecretBox(join(data, 'secret.key')),
      paths: { data }
    }
    const engine = fakeEngine(await fakeServer(), join(data, 'engine-home'))
    const s = createCoreServices({ host, engine, baseUrl: await engine.baseUrl(), tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })

    for (const k of ['engine', 'baseUrl', 'auth', 'http', 'connection', 'inbox', 'inboxActions', 'asks', 'chat', 'prefs', 'cron', 'discussions', 'talks', 'projects', 'proposals', 'botProjects'] as const) {
      expect(s[k], k).toBeTruthy()
    }
    expect(s.engine).toBe(engine)
    expect(s.chat.projects).toBe(s.projects)
    expect((await s.connection.getState()).server).toBe('up')

    // The state files land under host.paths.data, with today's names.
    s.prefs.set({ briefTime: '07:30' })
    s.inbox.upsertExternal({ key: 'x:1', kind: 'done', title: 't', who: 'w', at: 1 })
    for (const f of ['prefs.json', 'state.json']) expect(fs.existsSync(join(data, f)), f).toBe(true)
  })

  it('the projects follow a renamed and a deleted bot, and have no apps here', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    cleanup.push(() => setBotWatcher(null))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const s = createCoreServices({ host, engine: fakeEngine('http://127.0.0.1:9', data), baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
    s.prefs.set({ documentRoots: [{ label: 'Docs', path: join(data, 'docs') }] })
    const { id } = await s.projects.create({ name: 'A' })
    s.projects.link({ kind: 'job', key: 'neo/j1' }, id)
    const links = () => Object.keys(JSON.parse(fs.readFileSync(join(data, 'nisso-projects.json'), 'utf8')).links)
    tellBotRenamed('neo', 'leo')
    expect(links()).toEqual(['job:leo/j1'])
    botDeleted('leo')
    expect(links()).toEqual([])
    const r = await s.projects.items(id)
    expect(r.apps).toEqual([])
    expect(r.failed).not.toContain('apps')
  })

  it('the rejection of a to-do in the inbox rejects the proposal', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const s = createCoreServices({ host, engine: fakeEngine('http://127.0.0.1:9', data), baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
    await s.botProjects.propose('neo', null, { name: 'A', description: '', withConversation: false, documents: [], tasks: [] })
    await s.inboxActions.reject(s.inbox.items()[0], '')
    expect((await s.projects.state()).proposals).toMatchObject([{ name: 'A', status: 'rejected' }])
  })

  it('tells only an engine of its own about the projects', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const written = async (owned: boolean) => {
      const home = join(data, `home-${owned}`)
      fs.mkdirSync(home)
      const engine = { ...fakeEngine('http://127.0.0.1:9', home), owned }
      const s = createCoreServices({ host, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
      await s.projects.syncEngine()
      return fs.readdirSync(home)
    }
    expect(await written(false)).toEqual([])
    expect(await written(true)).toEqual(['nisso-kanban.json', 'nisso-projects-index.json', 'nisso-questions.json'])
  })

  it('writes the questions switch at start and on every change, for an engine of its own only', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const home = join(data, 'home')
    fs.mkdirSync(home)
    const file = join(home, 'nisso-questions.json')
    const prefs = new Prefs(new StateFile(join(data, 'prefs.json')))
    const other = join(data, 'other')
    fs.mkdirSync(other)
    createCoreServices({ host, engine: { ...fakeEngine('http://127.0.0.1:9', other), owned: false }, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false, prefs })
    expect(fs.readdirSync(other)).toEqual([])
    createCoreServices({ host, engine: { ...fakeEngine('http://127.0.0.1:9', home), owned: true }, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false, prefs })
    expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":false}')
    createAppPrefs(prefs, { available: false, get: () => false, set: () => {} }).set({ botsAnswerQuestions: true })
    expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":true}')
    createAppPrefs(prefs, { available: false, get: () => false, set: () => {} }).set({ botsAnswerQuestions: false })
    expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":false}')
  })

  it('a bot that passes a question on: the engine is asked with the switch on only, and an older one changes nothing', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const asked: string[] = []
    let knows = true
    const base = await fakeServer((req, res) => {
      const { pathname, search } = new URL(req.url ?? '', 'http://x')
      const answer = (body: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (pathname.startsWith('/api/plugins/kanban/tasks/')) return answer({ task: { id: 't1', title: 'T', status: 'blocked', assignee: 'seo' }, comments: [] })
      asked.push(`${req.method} ${pathname.replace('/api/plugins/kanban/nisso/', '')}${search}`)
      if (!knows) return void res.writeHead(404).end()
      answer(req.method === 'POST' ? { ok: true } : { giver: true, open: true, with_owner: false, conversation: null })
    })
    const s = createCoreServices({ host, engine: fakeEngine(base, join(data, 'home')), baseUrl: base, tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false, authOptions: { noAuth: true } })
    const ask = (taskId = 't1') => s.asks.ask('nim', { question: 'Q', taskId, board: 'main' })
    expect((await ask()).passedOn).toBeUndefined()
    expect(asked).toEqual([])
    s.prefs.set({ botsAnswerQuestions: true })
    expect((await ask()).passedOn).toBe(true)
    const q = '?board=main&task_id=t1'
    expect(asked).toEqual([`GET question${q}`, `POST question/with-owner${q}`])
    const passedOn = () => JSON.parse(fs.readFileSync(join(data, 'question-stats.json'), 'utf8')).passedOn
    expect(passedOn()).toBe(1)
    knows = false
    expect((await ask('t2')).passedOn).toBeUndefined()
    expect(asked).toHaveLength(3)
    expect(passedOn()).toBe(1)
  })

  it('a question is talked over where it came from with the switch off too, and a button answer goes into the conversation that asked', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    let status = 200
    const base = await fakeServer((req, res) => {
      const { pathname } = new URL(req.url ?? '', 'http://x')
      const answer = (body: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (pathname.endsWith('/messages')) return answer({ messages: [] })
      if (pathname.startsWith('/api/sessions/')) return answer({ id: pathname.split('/').pop(), source: 'gui', title: null })
      if (status !== 200) return void res.writeHead(status).end()
      answer({ giver: false, open: true, with_owner: false, conversation: { session_id: 'g1', profile: 'nim' } })
    })
    const s = createCoreServices({ host, engine: fakeEngine(base, join(data, 'home')), baseUrl: base, tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false, authOptions: { noAuth: true } })
    const submitted: Record<string, unknown>[] = []
    const call = async (method: string, params: object) => {
      if (method === 'prompt.submit') submitted.push(params as Record<string, unknown>)
      return method === 'session.resume' ? { session_id: 'rt1', running: false, open_requests: [] } : { status: 'streaming' }
    }
    s.chat.attach(Object.assign(new EventEmitter(), { call, reply: () => undefined, replyError: () => undefined, whenReady: async () => undefined }) as ChatSocketLike, () => undefined)
    const item = { key: 'kanban:main:t1', kind: 'blocked' as const, title: 'T', who: 'seo', board: 'main', taskId: 't1', at: 1 }
    expect(await s.talks.find(item)).toEqual({ storedId: 'g1', profile: 'nim' })
    status = 404
    expect(await s.talks.find(item)).toBeNull()
    status = 500
    await expect(s.talks.find(item)).rejects.toThrow('inbox.taskLookupFailed')
    expect(submitted).toEqual([])

    await s.asks.ask('seo', { question: 'Which colour?', origin: { storedId: 's1', profile: 'seo' } })
    await s.asks.answer('ask:seo:seo', 'Blue')
    expect(submitted).toEqual([expect.objectContaining({ session_id: 'rt1', queued: true, text: expect.stringMatching(/^Blue\n\n<nisso-question>\n.* answers your question "Which colour\?" \(ask_\w+\)\. /) })])
    expect(s.asks.pendingAnswers('seo')).toEqual([])
  })

  it('says that the bots know their project only with an engine of its own whose core pack has the projects plugin', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const host: Host = { kind: 'server', notify: () => undefined, secretBox: fileSecretBox(join(data, 'secret.key')), paths: { data } }
    const pack = (dir: string, plugins: Record<string, string>) => {
      fs.mkdirSync(dir, { recursive: true })
      const manifest = { id: 'e-0.23.6-1', kind: 'core', hermes: { version: '0.23.6', commit: 'abc', entry: 'hermes/bin/hermes' }, plugins, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' }
      fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify(manifest))
    }
    const active = (id: string | null) => {
      fs.mkdirSync(join(data, 'engine'), { recursive: true })
      fs.writeFileSync(join(data, 'engine', 'state.json'), JSON.stringify({ ...defaultEngineState(), core: { ...defaultEngineState().core, active: id } }))
    }
    pack(join(data, 'engine', 'runtime', 'e-core-6'), { nissoMemory: 'plugins/m' })
    pack(join(data, 'engine', 'runtime', 'e-core-7'), { nissoMemory: 'plugins/m', nissoProjects: 'plugins/nisso_projects' })
    pack(join(data, 'vps-pack'), { nissoProjects: 'plugins/nisso_projects' })
    const context = async (owned: boolean, packDir?: string) => {
      const engine = { ...fakeEngine('http://127.0.0.1:9', join(data, 'home')), owned }
      const s = createCoreServices({ host, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false, packDir })
      return (await s.projects.state()).projectContext
    }
    active('e-core-6')
    expect([await context(true), await context(false)]).toEqual([false, false])
    active('e-core-7')
    expect([await context(true), await context(false)]).toEqual([true, false])
    active(null)
    expect([await context(true), await context(true, join(data, 'vps-pack'))]).toEqual([false, true])
  })

  it('the token store seals with the host secret box', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    let sealed = 0
    const box = fileSecretBox(join(data, 'secret.key'))
    const host: Host = {
      kind: 'server',
      notify: () => undefined,
      secretBox: { seal: (p) => (sealed++, box.seal(p)), open: (b) => box.open(b) },
      paths: { data }
    }
    const engine = fakeEngine('http://127.0.0.1:9', data)
    const s = createCoreServices({ host, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
    s.auth.acceptTokenResponse({ access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, provider: 'p', user_id: 'u' })
    expect(sealed).toBeGreaterThan(0)
    expect(fs.readFileSync(join(data, 'tokens.bin')).subarray(0, 2).toString()).toBe('v1')
    expect(s.auth.state).toBe('signed-in')
  })
})
