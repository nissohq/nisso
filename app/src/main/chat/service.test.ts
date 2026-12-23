// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { dropStaged, forgetStaged, setStagingDir, stageFile, STAGING_DIR } from './staging'
import type { InboxItem } from '../../shared/inbox'
import type { ChatEvent } from '../../shared/chat'
import { decodeError } from '../../shared/i18n/errors'
import { EngineHttpError } from '../engine-api/http'
import { withMediaNote } from '../../shared/media'
import { ChatService, CHAT_UNAVAILABLE, chatError, type ChatSocketLike } from './service'
import { RpcError, SocketClosedError } from './socket'
import { InboxActions } from '../inbox/actions'
import { DiscussionService } from '../inbox/discussions'
import { ScreenHold, watchApprovals } from '../screen/hold'

class FakeSocket extends EventEmitter implements ChatSocketLike {
  handlers: Record<string, (params: any) => any> = {}
  calls: { method: string; params: any }[] = []
  ready = true
  call = vi.fn(async (method: string, params: any) => {
    this.calls.push({ method, params })
    const h = this.handlers[method]
    if (!h) throw new Error(`unexpected ${method}`)
    return h(params)
  })
  reply = vi.fn()
  replyError = vi.fn()
  whenReady = vi.fn(async () => {
    if (!this.ready) throw new Error('not live')
  })
}

const row = (id: number, role = 'user') => ({
  id, role, content: `m${id}`, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1000 + id
})

function mkHttp(sessions: Record<string, { source: string; title?: string | null; profile?: string; count?: number; shuffle?: boolean }>) {
  return {
    get: vi.fn(async (path: string, q: Record<string, any> = {}): Promise<any> => {
      const m = path === '/api/sessions/search' ? null : /^\/api\/sessions\/([^/]+)(\/messages)?$/.exec(path)
      if (m) {
        const s = sessions[decodeURIComponent(m[1])]
        if (!s) throw new EngineHttpError(404, '{"detail":"session not found"}')
        if (!m[2]) return { id: m[1], source: s.source, title: s.title ?? null, profile: s.profile ?? 'default' }
        // like the real server with order=latest: pages back from the newest, each page chronological
        // (persistence/sqlite/conversation/_store/messages.py get_messages(latest=True))
        const all = Array.from({ length: s.count ?? 3 }, (_, i) => row(i + 1))
        const offset = Number(q.offset ?? 0)
        const page = all.slice().reverse().slice(offset, offset + Number(q.limit)).reverse()
        const messages = s.shuffle ? [...page.filter((_, i) => i % 2), ...page.filter((_, i) => !(i % 2))] : page
        return { messages, pagination: { total: all.length, offset, limit: q.limit, returned: page.length } }
      }
      if (path === '/api/sessions') {
        return {
          sessions: [
            { id: 'a', title: 'A', preview: 'pa', last_active: 5, source: 'gui', profile: 'default', model: 'x' },
            { id: 'b', title: null, preview: null, last_active: 4, source: 'cli', profile: 'default' }
          ]
        }
      }
      if (path === '/api/sessions/search') {
        return { results: [{ session_id: 'a', snippet: 'result', source: 'gui', last_active: 5, title: 'A' }] }
      }
      throw new Error(`unexpected GET ${path}`)
    }),
    send: vi.fn(async (_m: string, _p: string, _b?: unknown, _q?: Record<string, any>): Promise<any> => ({ ok: true }))
  }
}

function mkStore() {
  const items: InboxItem[] = []
  return {
    items: () => items,
    upsertExternal: vi.fn((i: InboxItem) => {
      const idx = items.findIndex((x) => x.key === i.key)
      if (idx >= 0) {
        items[idx] = i
        return false
      }
      items.push(i)
      return true
    }),
    resolve: vi.fn((key: string) => {
      const idx = items.findIndex((x) => x.key === key)
      if (idx >= 0) items.splice(idx, 1)
    })
  }
}

function setup(sessions = { s1: { source: 'gui', title: 'First' } } as Record<string, any>, attentive?: () => boolean, mediaNote = false) {
  const http = mkHttp(sessions)
  const store = mkStore()
  const svc = new ChatService(http, store, { mediaNote, ...(attentive ? { isRendererAttentive: attentive } : {}) })
  const sock = new FakeSocket()
  let n = 0
  sock.handlers['session.resume'] = (p) => ({ session_id: `rt${++n}`, session_key: p.session_id, running: false, open_requests: [] })
  sock.handlers['session.create'] = () => ({ session_id: `rt${++n}`, stored_session_id: 'new1', info: {} })
  sock.handlers['prompt.submit'] = () => ({ status: 'streaming' })
  sock.handlers['session.interrupt'] = () => ({ ok: true })
  const notify = vi.fn()
  svc.attach(sock, notify)
  const events: ChatEvent[] = []
  const requests: [string, any][] = []
  svc.on('event', (e: ChatEvent) => events.push(e))
  svc.on('request', (id: string, r: any) => requests.push([id, r]))
  return { http, store, svc, sock, notify, events, requests }
}

const ev = (sock: FakeSocket, type: string, session_id: string, payload: any = {}, seq?: number) =>
  sock.emit('event', { type, session_id, payload, seq })

describe('a client whose window is closed but goes on (the edge chat)', () => {
  const ask = (id: string, method = 'approval') => ({ id, method, params: { session_id: 'rt1', command: 'rm x', description: 'Delete it', choices: ['once', 'deny'] } })

  it('does not keep a question quiet', async () => {
    const { svc, sock, notify } = setup(undefined, () => true)
    await svc.open('s1', 'default', 'edge')
    sock.emit('request', ask('r1'))
    svc.setAway('edge', true)
    sock.emit('request', ask('r2'))
    svc.setAway('edge', false)
    sock.emit('request', ask('r3'))
    expect(notify.mock.calls.map((c) => c[1])).toEqual([true, false, true])
  })

  it('does not count when another window shows the conversation', async () => {
    const { svc, sock, notify } = setup(undefined, () => true)
    await svc.open('s1', 'default', 'edge')
    await svc.open('s1', 'default')
    svc.setAway('edge', true)
    sock.emit('request', ask('r1'))
    expect(notify.mock.calls.map((c) => c[1])).toEqual([true])
  })

  it('cannot type a password: declined at once', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default', 'edge')
    svc.setAway('edge', true)
    sock.emit('request', ask('r1', 'sudo'))
    expect(sock.reply).toHaveBeenCalledWith('r1', { value: '' })
  })
})

describe('ChatService', () => {
  it('open resumes with omit_messages and loads the latest page in chronological order', async () => {
    const { svc, sock, http } = setup()
    const o = await svc.open('s1', 'default')
    expect(sock.calls).toEqual([{ method: 'session.resume', params: { session_id: 's1', profile: 'default', omit_messages: true } }])
    expect(http.get).toHaveBeenCalledWith('/api/sessions/s1', { profile: 'default' })
    expect(http.get).toHaveBeenCalledWith('/api/sessions/s1/messages', {
      profile: 'default', order: 'latest', limit: 200, include_compacted: false, inline_images: false
    })
    expect(o).toMatchObject({ storedId: 's1', profile: 'default', title: 'First', hasOlder: false, running: false, readOnly: false, pending: [] })
    expect(o.rows.map((r) => r.id)).toEqual([1, 2, 3])
  })

  it('automatic sources open read-only without resume', async () => {
    const { svc, sock } = setup({ k1: { source: 'kanban', profile: 'nim' }, c1: { source: 'cron_output' } })
    const o = await svc.open('k1', 'nim')
    expect(o.readOnly).toBe('automatic')
    expect(o.rows).toHaveLength(3)
    expect((await svc.open('c1', 'default')).readOnly).toBe('automatic')
    expect(sock.calls).toEqual([])
  })

  it('one that is only read is not resumed, not even after a reconnect; one that runs already stays so', async () => {
    const id = 'share-0123456789abcdef'
    const { svc, sock } = setup({ g1: { source: 'gui', profile: id }, g2: { source: 'gui', profile: id } })
    const o = await svc.open('g1', id, 'guest:1', { guest: id, read: true })
    expect([o.readOnly, o.rows.length]).toEqual(['automatic', 3])
    expect((await svc.older('g1', 0)).rows).toHaveLength(3)
    sock.emit('reconnected')
    await new Promise((r) => setTimeout(r, 10))
    expect(sock.calls).toEqual([])
    await expect(svc.submit('g1', 'x', [], { guest: id })).rejects.toThrow('readOnly')
    expect((await svc.open('g1', id)).readOnly).toBe('guest')
    await svc.open('g2', id, 'guest:1', { guest: id })
    expect((await svc.open('g2', id, 'guest:1', { guest: id, read: true })).readOnly).toBe(false)
    svc.close('g1', 'guest:1')
  })

  it('automatic sessions open even while the socket is down', async () => {
    const { svc, sock } = setup({ k1: { source: 'subagent' } })
    sock.ready = false
    expect((await svc.open('k1', 'default')).readOnly).toBe('automatic')
  })

  it('loads latest page of 200 and older pages on demand', async () => {
    const { svc, http } = setup({ big: { source: 'gui', count: 450 } })
    const o = await svc.open('big', 'default')
    expect(o.rows).toHaveLength(200)
    expect(o.hasOlder).toBe(true)
    expect(o.rows[0].id).toBe(251)
    expect(o.rows.at(-1)!.id).toBe(450)
    const p2 = await svc.older('big', 200)
    expect(http.get).toHaveBeenLastCalledWith('/api/sessions/big/messages', {
      profile: 'default', order: 'latest', limit: 200, offset: 200, include_compacted: false, inline_images: false
    })
    expect(p2.rows.map((r) => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => 51 + i))
    expect(p2.hasOlder).toBe(true)
    const p3 = await svc.older('big', 400)
    expect(p3.rows).toHaveLength(50)
    expect(p3.hasOlder).toBe(false)
  })

  it('keeps chronological pages as they are and sorts any page by id ascending (defensive)', async () => {
    const { svc } = setup({ s1: { source: 'gui', count: 5 }, mixed: { source: 'gui', count: 450, shuffle: true } })
    expect((await svc.open('s1', 'default')).rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5])
    const o = await svc.open('mixed', 'default')
    expect(o.rows.map((r) => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => 251 + i))
    const older = await svc.older('mixed', 200)
    expect(older.rows.map((r) => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => 51 + i))
    // an older page goes in front of what is on screen: together they stay in id order
    const ids = [...older.rows, ...o.rows].map((r) => r.id)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
  })

  it('a prompt forwarded to the gateway owner emits forwarded; a plain queued one does not', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    sock.handlers['prompt.submit'] = () => ({ status: 'queued', admission_id: 'adm1', forwarded: true })
    expect(await svc.submit('s1', 'Hello')).toEqual({ status: 'queued' })
    expect(events).toContainEqual({ storedId: 's1', type: 'forwarded', payload: {} })
    events.length = 0
    sock.handlers['prompt.submit'] = () => ({ status: 'queued', text: 'x' })
    expect(await svc.submit('s1', 'Hello')).toEqual({ status: 'queued' })
    expect(events.some((e) => e.type === 'forwarded')).toBe(false)
  })

  it('session rows carry their compression chain ids (lineage) when the server sends them', async () => {
    const http = { get: vi.fn(async () => ({ sessions: [
      { id: 'tip', title: 'SEO', _lineage_ids: ['root', 'mid', 'tip'], _lineage_root_id: 'root', profile: 'default' },
      { id: 'solo', title: 'One', profile: 'default' }
    ] })) }
    const svc = new ChatService(http as any, mkStore() as any, {})
    const rows = await svc.sessions({})
    expect(rows[0].lineage).toEqual(['tip', 'root', 'mid'])
    expect(rows[1].lineage).toBeUndefined()
  })

  it('interrupt reports the server status (not_interrupted when nothing ran)', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    sock.handlers['session.interrupt'] = () => ({ status: 'not_interrupted', interrupted: false })
    expect(await svc.interrupt('s1')).toEqual({ status: 'not_interrupted' })
    sock.handlers['session.interrupt'] = () => ({ status: 'interrupted' })
    expect(await svc.interrupt('s1')).toEqual({ status: 'interrupted' })
  })

  it('interruptProfile stops the running turns of one bot only, also one that was not opened here', async () => {
    const { svc, sock, http } = setup({ s1: { source: 'gui', profile: 'kira' }, s2: { source: 'gui', profile: 'anna' } })
    await svc.open('s1', 'kira')
    await svc.open('s2', 'anna')
    sock.handlers['session.active_list'] = () => ({
      sessions: [
        { id: 'rt1', session_key: 's1', status: 'working' },
        { id: 'rt2', session_key: 's2', status: 'working' },
        { id: 'rt8', session_key: 'phone', status: 'starting' },
        { id: 'rt9', session_key: 'theirs', status: 'working' },
        { id: 'rt7', session_key: 'resting', status: 'idle' }
      ]
    })
    http.get.mockImplementation(async (path: string, q: Record<string, any> = {}) => {
      if (path === '/api/sessions/phone' && q.profile === 'kira') return { id: 'phone' }
      if (path === '/api/sessions/theirs') throw new EngineHttpError(404, '{}')
      throw new Error(`unexpected GET ${path}`)
    })
    await svc.interruptProfile('kira')
    expect(sock.calls.filter((c) => c.method === 'session.interrupt').map((c) => c.params.session_id)).toEqual(['rt1', 'rt8'])
  })

  it('interruptProfile fails when it cannot tell whose a turn is, or cannot stop one; the others are stopped', async () => {
    const { svc, sock, http } = setup()
    sock.handlers['session.active_list'] = () => ({ sessions: [{ id: 'rt8', session_key: 'x', status: 'working' }, { id: 'rt9', session_key: 'y', status: 'working' }] })
    http.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/x')) throw new EngineHttpError(500, '{}')
      return { id: 'y' }
    })
    await expect(svc.interruptProfile('kira')).rejects.toThrow()
    expect(sock.calls.filter((c) => c.method === 'session.interrupt').map((c) => c.params.session_id)).toEqual(['rt9'])
  })

  it('steer sends session.steer and maps the vesper (rejected when no turn runs)', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    let sent: any = null
    sock.handlers['session.steer'] = (p: any) => ((sent = p), { status: 'queued', text: p.text })
    expect(await svc.steer('s1', 'rather briefly')).toEqual({ status: 'queued' })
    expect(sent).toMatchObject({ text: 'rather briefly' })
    sock.handlers['session.steer'] = () => ({ status: 'rejected', text: 'x' })
    expect(await svc.steer('s1', 'x')).toEqual({ status: 'rejected' })
  })

  it('slash: plain slash.exec output; skills fall back to command.dispatch; the exec error wins over routing noise', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    sock.handlers['slash.exec'] = (p: any) => {
      if (p.command.startsWith('usage')) return { output: 'Context: 10k' }
      if (p.command.startsWith('broken')) throw new RpcError(5030, 'slash worker start failed')
      throw new RpcError(4018, `skill command: use command.dispatch for /${p.command}`)
    }
    sock.handlers['command.dispatch'] = (p: any) => {
      if (p.name === 'seo') return { type: 'skill', name: 'seo', message: 'FULL SKILL PROMPT\n\nlook at it' }
      if (p.name === 'u') return { type: 'alias', target: '/usage' }
      throw new RpcError(4018, `not a quick/plugin/bundle/skill command: ${p.name}`)
    }
    expect(await svc.slash('s1', '/usage')).toEqual({ kind: 'output', text: 'Context: 10k' })
    expect(sock.calls.at(-1)).toEqual({ method: 'slash.exec', params: { session_id: 'rt1', command: 'usage' } })
    expect(await svc.slash('s1', '/seo look at it')).toEqual({ kind: 'send', message: 'FULL SKILL PROMPT\n\nlook at it' })
    expect(sock.calls.at(-1)).toEqual({ method: 'command.dispatch', params: { session_id: 'rt1', name: 'seo', arg: 'look at it' } })
    expect(await svc.slash('s1', '/u')).toEqual({ kind: 'output', text: 'Context: 10k' })
    await expect(svc.slash('s1', '/broken')).rejects.toThrow('slash worker start failed')
  })

  it('usage, context breakdown and the command catalog go to the open runtime session', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    sock.handlers['session.usage'] = () => ({ context_used: 5000, context_max: 200000, input: 4000, output: 900, calls: 3 })
    sock.handlers['session.context_breakdown'] = () => ({
      categories: [{ id: 'system_prompt', label: 'Rendszerprompt', tokens: 3000 }, { id: 'conversation', label: '', tokens: 2000 }, { bad: 1 }],
      context_used: 5000, context_max: 200000, context_estimated: true
    })
    sock.handlers['commands.catalog'] = () => ({ categories: [{ name: 'Info', pairs: [['/usage', 'Usage']] }], commands: {}, skills: {} })
    expect(await svc.usage('s1')).toMatchObject({ contextUsed: 5000, contextMax: 200000, input: 4000, output: 900, calls: 3 })
    expect(await svc.contextBreakdown('s1')).toEqual({
      categories: [{ id: 'system_prompt', label: 'Rendszerprompt', tokens: 3000 }, { id: 'conversation', label: 'conversation', tokens: 2000 }],
      contextUsed: 5000, contextMax: 200000, estimated: true
    })
    expect(await svc.commands('default', 's1')).toEqual([{ name: 'usage', description: 'Usage', category: 'info', kind: 'command', takesArg: false }])
    expect(sock.calls.at(-1)).toEqual({ method: 'commands.catalog', params: { session_id: 'rt1' } })
    await svc.commands('nim')
    expect(sock.calls.at(-1)).toEqual({ method: 'commands.catalog', params: { profile: 'nim' } })
    await expect(svc.usage('nope')).rejects.toThrow()
  })

  it('chatError shows the server message for owner-busy, unconfirmed and unknown 4090 reasons', () => {
    const busy = 'The gateway is running a turn in this chat and this kind of message cannot join its queue. Nothing was sent.'
    expect(chatError(new RpcError(4090, busy, { reason: 'SESSION_OWNER_BUSY' })).message).toBe(busy)
    const unconf = 'It may already be queued there: check the chat before sending it again.'
    expect(chatError(new RpcError(4090, unconf, { reason: 'SESSION_OWNER_UNCONFIRMED' })).message).toBe(unconf)
    expect(chatError(new RpcError(4090, 'something new', { reason: 'BRAND_NEW' })).message).toBe('something new')
    expect(chatError(new RpcError(4090, 'missing ok')).message).toBe('missing ok')
    expect(chatError(new RpcError(4090, 'x', { reason: 'SESSION_NOT_OWNED' })).message).toBe('⟦chat.sessionNotOwned⟧{}')
  })

  it('submit 4090 SESSION_NOT_OWNED marks session read-only', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    sock.handlers['prompt.submit'] = () => {
      throw new RpcError(4090, 'session not owned', { reason: 'SESSION_NOT_OWNED' })
    }
    const r = await svc.submit('s1', 'Hello')
    expect(r).toEqual({ status: 'readonly' })
    expect(events).toContainEqual({ storedId: 's1', type: 'readonly', payload: { readOnly: 'elsewhere' } })
    // re-open reports it read-only
    sock.handlers['prompt.submit'] = () => ({ status: 'streaming' })
    expect((await svc.open('s1', 'default')).readOnly).toBe('elsewhere')
  })

  it('submit attaches each path via file.attach and includes @file ref in the prompt text', async () => {
    const { svc, sock } = setup()
    sock.handlers['file.attach'] = (p) => ({ ref_text: `@file:${p.name}`, uploaded: true })
    await svc.open('s1', 'default')
    await svc.submit('s1', 'Look at it', ['/h/uploads/web-1-a.txt', '/h/uploads/web-2-b.png'])
    const attach = sock.calls.filter((c) => c.method === 'file.attach')
    expect(attach.map((c) => c.params)).toEqual([
      { session_id: 'rt1', path: '/h/uploads/web-1-a.txt', name: 'web-1-a.txt' },
      { session_id: 'rt1', path: '/h/uploads/web-2-b.png', name: 'web-2-b.png' }
    ])
    expect(sock.calls.at(-1)).toEqual({ method: 'prompt.submit', params: { session_id: 'rt1', text: 'Look at it\n@file:web-1-a.txt\n@file:web-2-b.png' } })
  })

  it('when the gateway cannot see the staged file, the bytes go as a data URL', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'att-'))
    const path = join(dir, '0123456789ab-notes.md')
    await writeFile(path, '# hi')
    const { svc, sock } = setup()
    sock.handlers['file.attach'] = (p: any) => {
      if (p.path) throw new RpcError(5028, 'file not found on gateway and no data_url provided')
      return { ref_text: `@file:${p.name}` }
    }
    await svc.open('s1', 'default')
    await svc.submit('s1', 'Look', [path])
    const attach = sock.calls.filter((c) => c.method === 'file.attach').map((c) => c.params)
    expect(attach[0]).toMatchObject({ path, name: 'notes.md' })
    expect(attach[1]).toEqual({ session_id: 'rt1', data_url: 'data:text/markdown;base64,IyBoaQ==', name: 'notes.md' })
    expect(sock.calls.at(-1)?.params).toEqual({ session_id: 'rt1', text: 'Look\n@file:notes.md' })
  })

  describe('a staged file', () => {
    let dir: string
    const stage = async (size = 4, name = 'video.mov') => {
      const { path } = await stageFile(new Uint8Array(1), name, dir)
      fs.truncateSync(path, size)
      return path
    }
    beforeEach(() => setStagingDir((dir = fs.mkdtempSync(join(tmpdir(), 'svc-stage-')))))
    afterEach(() => {
      setStagingDir(STAGING_DIR)
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('goes once the message is in and the engine has its own copy, and only then', async () => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: true })
      sock.handlers['prompt.submit'] = () => {
        expect(fs.existsSync(path)).toBe(true)
        throw new RpcError(4009, 'busy')
      }
      // The message did not go: it is sent again with the same file.
      await expect(svc.submit('s1', 'Cut it', [path])).rejects.toThrow()
      expect(fs.existsSync(path)).toBe(true)
      // The engine works with the file where it is.
      sock.handlers['prompt.submit'] = () => ({ status: 'streaming' })
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: false })
      await svc.submit('s1', 'Cut it', [path])
      expect(fs.existsSync(path)).toBe(true)
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: true })
      await svc.submit('s1', 'Cut it', [path])
      expect(fs.existsSync(path)).toBe(false)
    })

    it("never deletes the owner's own file", async () => {
      const own = join(dir, 'own.mov')
      fs.writeFileSync(own, 'x')
      const { svc, sock } = setup()
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: true })
      await svc.open('s1', 'default')
      await svc.submit('s1', 'Look', [own])
      expect(fs.existsSync(own)).toBe(true)
    })

    it('a big one has time to be copied, and is never sent as bytes', async () => {
      const path = await stage(17 * 1024 * 1024)
      const { svc, sock } = setup()
      sock.handlers['file.attach'] = () => {
        throw new RpcError(5028, 'file not found on gateway and no data_url provided')
      }
      await svc.open('s1', 'default')
      await expect(svc.submit('s1', 'Cut it', [path])).rejects.toThrow('⟦chat.fileNotThere⟧{"mb":16}')
      const attach = sock.call.mock.calls.filter(([m]) => m === 'file.attach') as unknown[][]
      expect(attach).toEqual([['file.attach', { session_id: 'rt1', path, name: 'video.mov' }, 600_000]])
      expect(sock.calls.some((c) => c.method === 'prompt.submit')).toBe(false)
      // An engine that is slow or has no room is not one that cannot see the file.
      sock.handlers['file.attach'] = () => {
        throw new RpcError(-32000, 'timeout')
      }
      await expect(svc.submit('s1', 'Cut it', [path])).rejects.toThrow('⟦chat.unavailable⟧')
      sock.handlers['file.attach'] = () => {
        throw new RpcError(5028, '[Errno 28] No space left on device')
      }
      await expect(svc.submit('s1', 'Cut it', [path])).rejects.toThrow('⟦chat.noRoomFile⟧')
    })

    it('a refusal that has nothing to do with the file keeps its own reason', async () => {
      const path = await stage(17 * 1024 * 1024)
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      const refuse = (code: number, message: string, data?: unknown) => {
        sock.handlers['file.attach'] = () => {
          throw new RpcError(code, message, data)
        }
        return svc.submit('s1', 'Cut it', [path])
      }
      await expect(refuse(4090, 'refused', { reason: 'invalid_params' })).rejects.toThrow('⟦chat.fileNotThere⟧')
      await expect(refuse(5028, '[Errno 13] Permission denied')).rejects.toThrow('⟦chat.engineRpc⟧')
      await expect(refuse(4009, 'settling')).rejects.toThrow('⟦chat.sessionSettling⟧')
      await expect(refuse(4007, 'session not found')).rejects.toThrow(chatError(new RpcError(4007, '')).message)
      expect(await refuse(4090, 'owned', { reason: 'SESSION_NOT_OWNED' })).toEqual({ status: 'readonly' })
    })

    it('never goes while a message is being sent with it, not even by another message that took it along', async () => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: true })
      sock.handlers['prompt.submit'] = async () => {
        await dropStaged(path)
        expect(fs.existsSync(path)).toBe(true)
        return { status: 'streaming' }
      }
      await svc.submit('s1', 'Cut it', [path])
      expect(fs.existsSync(path)).toBe(false)
    })

    it.each([
      ['it was taken', () => ({ status: 'streaming' }), undefined],
      ['the connection broke', () => { throw new SocketClosedError() }, 1],
      ['no answer came', () => { throw new RpcError(-32000, 'timeout') }, 1],
      ['it broke inside', () => { throw new RpcError(-32603, 'error') }, undefined],
      ['it may be queued with the owner', () => { throw new RpcError(4090, 'check', { reason: 'SESSION_OWNER_UNCONFIRMED' }) }, undefined]
    ])('that was handed to the engine is not deleted on request: %s', async (_n, how, mayBeSent) => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: false })
      await forgetStaged(await stage())
      sock.handlers['prompt.submit'] = how
      const e = await svc.submit('s1', 'Cut it', [path]).then(() => null, (x) => x)
      // The composer hears whether it is known that the message did not go.
      expect(decodeError(e)?.params.mayBeSent).toBe(mayBeSent)
      await forgetStaged(path)
      expect(fs.existsSync(path)).toBe(true)
    })

    it.each([
      ['busy', new RpcError(4009, 'busy')],
      ['not ours', new RpcError(4090, 'not owned', { reason: 'SESSION_NOT_OWNED' })],
      ['not saved', new RpcError(5070, 'disk full')]
    ])('that the engine clearly refused can be deleted again: %s', async (_n, no) => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: false })
      sock.handlers['prompt.submit'] = () => {
        throw no
      }
      await svc.submit('s1', 'Cut it', [path]).catch(() => null)
      await forgetStaged(path)
      expect(fs.existsSync(path)).toBe(false)
    })

    it('that may have gone out before stays, though the next try was refused', async () => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => ({ ref_text: '@file:x', uploaded: false })
      for (const no of [new SocketClosedError(), new RpcError(4009, 'busy')]) {
        sock.handlers['prompt.submit'] = () => {
          throw no
        }
        await svc.submit('s1', 'Cut it', [path]).catch(() => null)
      }
      await forgetStaged(path)
      expect(fs.existsSync(path)).toBe(true)
    })

    it('that the engine never got can still be deleted', async () => {
      const path = await stage()
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      sock.handlers['file.attach'] = () => {
        throw new SocketClosedError()
      }
      const e = await svc.submit('s1', 'Cut it', [path]).catch((x) => x)
      expect(decodeError(e)).toEqual({ code: 'chat.unavailable', params: {} })
      await forgetStaged(path)
      expect(fs.existsSync(path)).toBe(false)
    })

    it('that is gone says so', async () => {
      const path = await stage()
      fs.rmSync(path)
      const { svc, sock } = setup()
      sock.handlers['file.attach'] = () => {
        throw new RpcError(5028, 'file not found on gateway and no data_url provided')
      }
      await svc.open('s1', 'default')
      await expect(svc.submit('s1', 'Cut it', [path])).rejects.toThrow('⟦chat.attachedGone⟧')
    })

    it('those that are gone are named, before anything of the message goes', async () => {
      const [a, b, c] = [await stage(), await stage(), await stage()]
      fs.rmSync(a)
      fs.rmSync(c)
      const { svc, sock } = setup()
      await svc.open('s1', 'default')
      const e = await svc.submit('s1', 'Cut it', [a, b, c]).catch((x) => x)
      expect(decodeError(e)).toEqual({ code: 'chat.attachedGone', params: { name: 'video.mov, video.mov', file: `${basename(a)}/${basename(c)}` } })
      expect(sock.calls.some((x) => x.method === 'file.attach' || x.method === 'prompt.submit')).toBe(false)
      expect(fs.existsSync(b)).toBe(true)
    })
  })

  it('submit with only attachments sends the refs alone', async () => {
    const { svc, sock } = setup()
    sock.handlers['file.attach'] = () => ({ ref_text: '@file:x' })
    await svc.open('s1', 'default')
    await svc.submit('s1', '', ['/h/u/x'])
    expect(sock.calls.at(-1)?.params).toEqual({ session_id: 'rt1', text: '@file:x' })
  })

  it('submit without attachments calls no file.attach and sends the text unchanged', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    await svc.submit('s1', 'Hello')
    await svc.submit('s1', 'Hello', [])
    expect(sock.calls.some((c) => c.method === 'file.attach')).toBe(false)
    for (const c of sock.calls.filter((x) => x.method === 'prompt.submit')) expect(c.params).toEqual({ session_id: 'rt1', text: 'Hello' })
  })

  it('the first message of a session tells the engine this surface shows media; later ones and slash commands go as typed', async () => {
    const { svc, sock } = setup(undefined, undefined, true)
    await svc.open('s1', 'default')
    await svc.submit('s1', '/model')
    await svc.submit('s1', 'Make a picture')
    await svc.submit('s1', 'One more')
    const texts = sock.calls.filter((c) => c.method === 'prompt.submit').map((c) => c.params.text)
    expect(texts).toEqual(['/model', withMediaNote('Make a picture'), 'One more'])
  })

  it("a guest's message waits for the turn that runs, and gets a turn of its own (Ruling R15)", async () => {
    const id = 'share-0123456789abcdef'
    const { svc, sock } = setup({ g1: { source: 'gui', profile: id } })
    await svc.open('g1', id, 'guest:1', { guest: id })
    await svc.submit('g1', 'Hello', [], { guest: id })
    expect(sock.calls.at(-1)).toEqual({ method: 'prompt.submit', params: { session_id: 'rt1', text: 'Hello', queued: true } })
  })

  it('the owner\'s message can be made to wait for the turn that runs as well', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    await svc.submit('s1', 'Hello', [], { queued: true })
    expect(sock.calls.at(-1)).toEqual({ method: 'prompt.submit', params: { session_id: 'rt1', text: 'Hello', queued: true } })
  })

  it('submit sends prompt.submit with the runtime id; other errors are readable', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    expect(await svc.submit('s1', 'Hello')).toEqual({ status: 'streaming' })
    expect(sock.calls.at(-1)).toEqual({ method: 'prompt.submit', params: { session_id: 'rt1', text: 'Hello' } })
    sock.handlers['prompt.submit'] = () => {
      throw new RpcError(4090, 'busy', { reason: 'MAX_CONCURRENT_SESSIONS' })
    }
    await expect(svc.submit('s1', 'x')).rejects.toThrow('⟦chat.tooManySessions⟧{}')
    await expect(svc.submit('nope', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
  })

  it('events are re-keyed from runtime to stored id', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.delta', 'rt1', { text: 'He' }, 7)
    ev(sock, 'message.delta', 'zzz', { text: 'stranger' }, 8)
    ev(sock, 'sessions.changed', undefined as never)
    expect(events).toEqual([{ storedId: 's1', type: 'message.delta', payload: { text: 'He' }, seq: 7 }])
    // running is tracked from the stream
    ev(sock, 'message.start', 'rt1')
    expect((await svc.open('s1', 'default')).running).toBe(true)
  })

  describe('wake: a conversation opened for a report', () => {
    const resumes = (sock: FakeSocket) => sock.calls.filter((c) => c.method === 'session.resume').length
    const approval = { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', command: 'ls', choices: ['once', 'deny'] } }

    it('is opened once, and an approval of the turn it starts reaches the inbox', async () => {
      const { svc, sock, store, notify } = setup()
      expect(await svc.wake('s1', 'default')).toBe('woken')
      expect(await svc.wake('s1', 'default')).toBe('busy')
      expect(resumes(sock)).toBe(1)
      ev(sock, 'message.start', 'rt1')
      sock.emit('request', approval)
      expect(store.items().map((i) => [i.sessionId, i.title])).toEqual([['s1', 'First']])
      expect(notify).toHaveBeenCalledTimes(1)
      ev(sock, 'message.complete', 'rt1')
      expect(await svc.wake('s1', 'default')).toBe('woken') // let go of after its turn, so it is opened again
      expect(resumes(sock)).toBe(2)
    })

    it('one that the user has open is left as it is', async () => {
      const { svc, sock, events } = setup()
      await svc.open('s1', 'default')
      expect(await svc.wake('s1', 'default')).toBe('woken')
      ev(sock, 'message.start', 'rt1')
      expect(await svc.wake('s1', 'default')).toBe('busy')
      expect(resumes(sock)).toBe(1)
      expect(events.map((e) => e.storedId)).toEqual(['s1'])
    })

    it('one open under an earlier id keeps its events', async () => {
      const { svc, sock, events } = setup({ s1: { source: 'gui' }, s2: { source: 'gui' } })
      sock.handlers['session.resume'] = () => ({ session_id: 'rt1', running: false, open_requests: [] })
      await svc.open('s1', 'default')
      expect(await svc.wake('s2', 'default')).toBe('woken')
      ev(sock, 'message.start', 'rt1')
      expect(events.map((e) => e.storedId)).toEqual(['s1'])
    })

    it('the user can open it meanwhile, and a turn that never starts lets go of it', async () => {
      vi.useFakeTimers()
      try {
        const { svc, sock } = setup({ s1: { source: 'gui' }, s2: { source: 'gui' } })
        await svc.wake('s1', 'default')
        await svc.wake('s2', 'default')
        await svc.open('s1', 'default')
        expect(resumes(sock)).toBe(2)
        await vi.advanceTimersByTimeAsync(3 * 60_000)
        await svc.wake('s1', 'default')
        expect(resumes(sock)).toBe(2)
        await svc.wake('s2', 'default')
        expect(resumes(sock)).toBe(3)
      } finally {
        vi.useRealTimers()
      }
    })

    it("never a guest's, nor an automatic run", async () => {
      const { svc, sock } = setup({ s1: { source: 'cron' } })
      expect(await svc.wake('g1', 'share-0123456789abcdef')).toBe('no')
      expect(await svc.wake('s1', 'default')).toBe('no')
      expect(resumes(sock)).toBe(0)
    })
  })

  it('reconnect resumes sessions and replays from last seq', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1', {}, 3)
    sock.calls.length = 0
    sock.emit('reconnected')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'resync')).toBe(true), { timeout: 10_000 })
    expect(sock.calls).toEqual([{ method: 'session.resume', params: { session_id: 's1', profile: 'default', omit_messages: true } }])
    expect(events.find((e) => e.type === 'resync')).toEqual({ storedId: 's1', type: 'resync', payload: { lastSeq: 3 } })
    // the new runtime id is mapped, the old one is dropped
    events.length = 0
    ev(sock, 'message.delta', 'rt1', { text: 'old' })
    ev(sock, 'message.delta', 'rt2', { text: 'new' })
    expect(events).toEqual([{ storedId: 's1', type: 'message.delta', payload: { text: 'new' }, seq: undefined }])
  })

  it('reconnect without a running turn resumes silently', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    sock.emit('reconnected')
    await vi.waitFor(() => expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(2), { timeout: 10_000 })
    await new Promise((r) => setTimeout(r, 5))
    expect(events.filter((e) => e.type === 'resync')).toEqual([])
  })

  it('server request for a background session raises inbox item', async () => {
    const { svc, sock, store, notify, requests } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1') // keeps the mapping while a turn runs
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', request_id: 'req-1', command: 'rm -rf x' } })
    expect(store.upsertExternal).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'chat:s1:srq-1', kind: 'chat-approval', title: 'First', who: 'default', sessionId: 's1' })
    )
    expect(notify).toHaveBeenCalledWith([expect.objectContaining({ key: 'chat:s1:srq-1' })], false)
    expect(requests).toEqual([['s1', { id: 'srq-1', method: 'approval', params: expect.objectContaining({ command: 'rm -rf x' }) }]])
    // answered from the app: reply + inbox item resolved
    svc.respond('srq-1', { choice: 'once' })
    expect(sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'once' })
    expect(store.resolve).toHaveBeenCalledWith('chat:s1:srq-1')
  })

  it('chat-approval item carries requestId and approval choices', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-7', method: 'approval', params: { session_id: 'rt1', command: 'ls', choices: ['once', 'deny'] } })
    expect(store.upsertExternal).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'chat:s1:srq-7', requestId: 'srq-7', request: { method: 'approval', choices: ['once', 'deny'] } })
    )
  })

  it('clarify item carries its questions', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', {
      id: 'srq-8', method: 'clarify',
      params: { session_id: 'rt1', questions: [{ qid: 'a', question: 'Which one?', choices: ['X', 'Y'] }, { id: 'b', question: 'Why?' }] }
    })
    expect(store.upsertExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'srq-8',
        request: {
          method: 'clarify',
          questions: [
            { id: 'a', question: 'Which one?', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: false },
            { id: 'b', question: 'Why?', options: [], multiSelect: false }
          ]
        }
      })
    )
  })

  it('server request for an open, attentive session reaches the renderer and the inbox, and is notified as seen', async () => {
    const { svc, sock, store, notify, requests } = setup()
    const o = await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-2', method: 'clarify', params: { session_id: 'rt1', questions: [] } })
    expect(requests).toHaveLength(1)
    expect(store.upsertExternal).toHaveBeenCalledWith(expect.objectContaining({ key: 'chat:s1:srq-2', kind: 'chat-approval' }))
    expect(notify.mock.calls).toEqual([[[expect.objectContaining({ key: 'chat:s1:srq-2' })], true]])
    expect(o.pending).toEqual([])
    // still pending when the session is opened again
    expect((await svc.open('s1', 'default')).pending.map((r) => r.id)).toEqual(['srq-2'])
  })

  it('request.cancel / approval.cancelled resolve the background inbox item', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', request_id: 'req-1' } })
    sock.emit('request', { id: 'srq-2', method: 'approval', params: { session_id: 'rt1', request_id: 'req-2' } })
    ev(sock, 'request.cancel', 'rt1', { id: 'srq-1' })
    expect(store.resolve).toHaveBeenCalledWith('chat:s1:srq-1')
    ev(sock, 'approval.cancelled', 'rt1', { request_ids: ['req-2'] })
    expect(store.resolve).toHaveBeenCalledWith('chat:s1:srq-2')
    expect(store.items()).toEqual([])
  })

  it('background sudo/secret requests are declined with an empty value', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-3', method: 'sudo', params: { session_id: 'rt1' } })
    expect(sock.reply).toHaveBeenCalledWith('srq-3', { value: '' })
    expect(store.upsertExternal).not.toHaveBeenCalled()
  })

  it('an open session raises sudo for the renderer and passes the typed value back', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-pw', method: 'sudo', params: { session_id: 'rt1', command: 'sudo ls' } })
    expect(sock.reply).not.toHaveBeenCalled()
    expect(store.upsertExternal).not.toHaveBeenCalled()
    expect(svc.pendingMethod('srq-pw')).toBe('sudo')
    svc.respond('srq-pw', { value: 'secret' })
    expect(sock.reply).toHaveBeenCalledWith('srq-pw', { value: 'secret' })
    expect(svc.pendingMethod('srq-pw')).toBeUndefined()
  })

  it('an open session raises vault.save_login / unlock / code for the renderer', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    for (const method of ['vault.save_login', 'vault.unlock_prompt', 'vault.code']) {
      sock.emit('request', { id: `srq-${method}`, method, params: { session_id: 'rt1', origin: 'https://www.tiktok.com', site: 'www.tiktok.com' } })
      expect(svc.pendingMethod(`srq-${method}`)).toBe(method)
    }
    expect(sock.reply).not.toHaveBeenCalled()
    svc.respond('srq-vault.save_login', { value: '{"identifier":"a@b.hu","password":"x"}' })
    expect(sock.reply).toHaveBeenCalledWith('srq-vault.save_login', { value: '{"identifier":"a@b.hu","password":"x"}' })
  })

  it('a background vault.save_login is declined with an empty value', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-v', method: 'vault.save_login', params: { session_id: 'rt1' } })
    expect(sock.reply).toHaveBeenCalledWith('srq-v', { value: '' })
  })

  it('unknown server-request methods are answered at once instead of leaving the agent waiting', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { svc, sock, store, requests } = setup()
    await svc.open('s1', 'default')
    const req = (id: string, method: string, params: object = {}) => sock.emit('request', { id, method, params: { session_id: 'rt1', ...params } })
    req('srq-1', 'vault.pick_item', { prompt: 'Which one?' })
    req('srq-2', 'login.prompt', { site: 'x' })
    req('srq-3', 'mfa.code')
    req('srq-4', 'otp.prompt', { choices: ['sms', 'app'] })
    req('srq-5', 'preview.read')
    req('srq-6', 'preview.act', { action: 'click' })
    req('srq-7', 'terminal.read')
    req('srq-8', 'window.read')
    req('srq-9', 'tour', { step: 1 })
    req('srq-10', 'setup_beat', { beat: 'name' })
    req('srq-11', 'theme.pick', { kind: 'accent' })
    req('srq-12', 'setup_beat', { beat: 'theme' })
    expect(sock.reply.mock.calls).toEqual([
      ['srq-1', { value: '' }],
      ['srq-2', { value: '' }],
      ['srq-3', { value: '' }],
      ['srq-4', {}]
    ])
    expect(sock.replyError.mock.calls).toEqual([
      ['srq-5', 4404, 'not shown'],
      ['srq-6', 4404, 'not shown'],
      ['srq-7', 4404, 'not shown'],
      ['srq-8', 4404, 'not shown'],
      ['srq-9', 4404, 'not shown'],
      ['srq-10', -32601, 'no handler'],
      ['srq-11', -32601, 'no handler'],
      ['srq-12', -32601, 'no handler']
    ])
    // nothing reaches the renderer or the inbox, and nothing stays pending
    expect(requests).toEqual([])
    expect(store.upsertExternal).not.toHaveBeenCalled()
    await expect(svc.open('s1', 'default').then((o) => o.pending)).resolves.toEqual([])
    // one console.info per unknown method
    const logged = info.mock.calls.map((c) => String(c[0]))
    expect(logged.filter((l) => l.includes("'setup_beat'"))).toHaveLength(1)
    expect(logged).toHaveLength(11)
    info.mockRestore()
  })

  it('approval.cancelled broadcast (empty session_id) is routed by the runtime id in its payload', async () => {
    const { svc, sock, store, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', request_id: 'req-1' } })
    expect(store.items()).toHaveLength(1)
    // session_lifecycle.py _announce_cancelled_gateway_approvals: broadcast with params.session_id ''
    ev(sock, 'approval.cancelled', '', { session_id: 'rt1', stored_session_id: 's1', reason: 'interrupted', cancelled_count: 1, request_ids: ['req-1'] })
    expect(store.items()).toEqual([])
    expect(events.at(-1)).toMatchObject({ storedId: 's1', type: 'approval.cancelled', payload: { request_ids: ['req-1'] } })
  })

  it('approval.cancelled without a known runtime still drops our approvals by request_id; foreign runtimes are ignored', async () => {
    const { svc, sock, store, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', request_id: 'req-1' } })
    sock.emit('request', { id: 'srq-2', method: 'approval', params: { session_id: 'rt1', request_id: 'req-2' } })
    events.length = 0
    ev(sock, 'approval.cancelled', '', { session_id: '', stored_session_id: 's1', request_ids: ['req-2'] })
    expect(store.items().map((i) => i.key)).toEqual(['chat:s1:srq-1'])
    expect(events).toContainEqual(expect.objectContaining({ storedId: 's1', type: 'approval.cancelled' }))
    // another client's runtime of some session: not ours, nothing happens
    ev(sock, 'approval.cancelled', '', { session_id: 'stranger', stored_session_id: 'x', request_ids: ['req-9'] })
    expect(store.items()).toHaveLength(1)
  })

  it('session.reclaimed broadcast: an open session is resumed again and the renderer reloads', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default') // rt1
    sock.emit('request', { id: 'srq-1', method: 'clarify', params: { session_id: 'rt1', questions: [] } })
    events.length = 0
    ev(sock, 'session.reclaimed', '', { session_id: 'rt1', stored_session_id: 's1', reason: 'idle_timeout' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'resync')).toBe(true))
    expect(events).toContainEqual({ storedId: 's1', type: 'request.cancel', payload: { id: 'srq-1', reason: 'reclaimed' } })
    expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(2)
    // the new runtime routes; the old one no longer does
    events.length = 0
    ev(sock, 'message.delta', 'rt1', { text: 'old' })
    ev(sock, 'message.delta', 'rt2', { text: 'new' })
    expect(events.map((e) => e.payload.text)).toEqual(['new'])
    expect(await svc.submit('s1', 'Hello')).toEqual({ status: 'streaming' })
    expect(sock.calls.at(-1)).toEqual({ method: 'prompt.submit', params: { session_id: 'rt2', text: 'Hello' } })
  })

  it('session.reclaimed of a closed session releases it; a foreign runtime is ignored', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'session.reclaimed', '', { session_id: 'stranger', stored_session_id: 's1', reason: 'idle_timeout' })
    expect(await svc.submit('s1', 'x')).toEqual({ status: 'streaming' })
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    ev(sock, 'session.reclaimed', '', { session_id: 'rt1', stored_session_id: 's1', reason: 'idle_timeout' })
    await expect(svc.submit('s1', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
    expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(1)
  })

  it('open fetches the transcript in parallel with session.resume, which may take up to 90 s', async () => {
    const { svc, sock, http } = setup()
    let release!: () => void
    sock.handlers['session.resume'] = (p) =>
      new Promise((r) => {
        release = () => r({ session_id: 'rt1', session_key: p.session_id, running: false, open_requests: [] })
      })
    const o = svc.open('s1', 'default')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    // the resume is still pending, the transcript is already on its way
    expect(http.get).toHaveBeenCalledWith('/api/sessions/s1/messages', expect.anything())
    release()
    expect((await o).rows.map((r) => r.id)).toEqual([1, 2, 3])
    expect(sock.call).toHaveBeenCalledWith('session.resume', expect.anything(), 90_000)
  })

  it('a failed transcript fetch during open leaves no unhandled rejection and reports the error', async () => {
    const { svc, http } = setup()
    const orig = http.get.getMockImplementation()!
    http.get.mockImplementation(async (path: string, q?: any) => {
      if (path.endsWith('/messages')) throw new EngineHttpError(500, 'x')
      return orig(path, q)
    })
    await expect(svc.open('s1', 'default')).rejects.toThrow('⟦chat.engineStatus⟧{"status":500}')
  })

  it('close releases the runtime mapping once the turn is over', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    svc.close('s1')
    ev(sock, 'message.delta', 'rt1', { text: 'x' })
    expect(events).toEqual([])
    await expect(svc.submit('s1', 'x')).rejects.toThrow()
  })

  it('two opens then one close keeps the session', async () => {
    const { svc } = setup()
    await svc.open('s1', 'default')
    await svc.open('s1', 'default')
    svc.close('s1')
    await expect(svc.submit('s1', 'x')).resolves.toBeTruthy()
  })

  it('second close releases the session', async () => {
    const { svc } = setup()
    await svc.open('s1', 'default')
    await svc.open('s1', 'default')
    svc.close('s1')
    svc.close('s1')
    await expect(svc.submit('s1', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
  })

  it('pending request survives a partner close', async () => {
    const { svc, sock } = setup()
    await svc.open('s1', 'default')
    await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-9', method: 'clarify', params: { session_id: 'rt1', questions: [] } })
    svc.close('s1')
    svc.respond('srq-9', { choice: 'once' })
    expect(sock.reply).toHaveBeenCalledWith('srq-9', { choice: 'once' })
  })

  it('create then second viewer open then one close keeps the session', async () => {
    const { svc, sock } = setup()
    sock.handlers['session.resume'] = (p) => ({ session_id: 'rt-r', session_key: p.session_id, running: false, open_requests: [] })
    await svc.create('default', 'Address') // new1, creator = 1 viewer
    await svc.open('new1', 'default')
    svc.close('new1')
    await expect(svc.submit('new1', 'x')).resolves.toBeTruthy()
    ev(sock, 'message.complete', (svc as any).records.get('new1').runtime)
    svc.close('new1')
    await expect(svc.submit('new1', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
  })

  it('failed open does not leak the count', async () => {
    const { svc, sock } = setup()
    const ok = sock.handlers['session.resume']
    sock.handlers['session.resume'] = () => { throw new Error('boom') }
    await expect(svc.open('s1', 'default')).rejects.toThrow()
    svc.close('s1')
    sock.handlers['session.resume'] = ok
    await svc.open('s1', 'default')
    svc.close('s1')
    await expect(svc.submit('s1', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
  })

  it('create returns stored id and maps runtime id', async () => {
    const { svc, sock, events } = setup()
    const o = await svc.create('nim', 'Address')
    expect(sock.calls[0].method).toBe('session.create')
    expect(sock.calls[0].params).toMatchObject({ profile: 'nim', title: 'Address' })
    expect(typeof sock.calls[0].params.idempotency_key).toBe('string')
    expect(o).toMatchObject({ storedId: 'new1', profile: 'nim', rows: [], readOnly: false, running: false })
    await svc.submit('new1', 'Hello')
    expect(sock.calls.at(-1)!.params).toEqual({ session_id: 'rt1', text: 'Hello' })
    ev(sock, 'session.title', 'rt1', { title: 'Hello' })
    expect(events).toEqual([{ storedId: 'new1', type: 'session.title', payload: { title: 'Hello' }, seq: undefined }])
  })

  it('create passes cwd to session.create when given', async () => {
    const { svc, sock } = setup()
    await svc.create('default', undefined, undefined, '/w/wt')
    expect(sock.calls[0].params).toMatchObject({ profile: 'default', cwd: '/w/wt' })
    await svc.create('default')
    expect(sock.calls.at(-1)!.params).not.toHaveProperty('cwd')
  })

  it('create passes model to session.create when given', async () => {
    const { svc, sock } = setup()
    await svc.create('nim', undefined, 'claude-x')
    expect(sock.calls[0].params).toMatchObject({ profile: 'nim', model: 'claude-x' })
  })

  it('create omits model when not given', async () => {
    const { svc, sock } = setup()
    await svc.create('nim')
    expect(sock.calls[0].params).not.toHaveProperty('model')
  })

  it('create still succeeds when server ignores model', async () => {
    const { svc, sock } = setup()
    sock.handlers['session.create'] = () => ({ session_id: 'rtZ', stored_session_id: 'new1', info: {} })
    const o = await svc.create('nim', undefined, 'claude-x')
    expect(o.storedId).toBe('new1')
  })

  it('a temporary (never submitted) session is re-created on reconnect under the same stored id', async () => {
    const { svc, sock, events } = setup()
    await svc.create('default')
    sock.handlers['session.resume'] = () => {
      throw new RpcError(4007, 'session not found')
    }
    sock.handlers['session.create'] = () => ({ session_id: 'rtX', stored_session_id: 'new2', info: {} })
    sock.emit('reconnected')
    await vi.waitFor(() => expect(sock.calls.filter((c) => c.method === 'session.create')).toHaveLength(2), { timeout: 10_000 })
    await new Promise((r) => setTimeout(r, 5))
    await svc.submit('new1', 'hi')
    expect(sock.calls.at(-1)!.params).toEqual({ session_id: 'rtX', text: 'hi' })
    ev(sock, 'message.delta', 'rtX', { text: 'a' })
    expect(events.at(-1)).toMatchObject({ storedId: 'new1', type: 'message.delta' })
  })

  it('tells of one made in a project before its first message, and of its new id after a reconnect', async () => {
    const { svc, sock } = setup()
    const told: unknown[][] = []
    svc.projects = { made: (...a) => !!told.push(['made', ...a]), sessionRenewed: (...a) => void told.push(['renewed', ...a]) }
    await svc.create('neo', undefined, undefined, undefined, 'desktop', { projectId: 'p_1' })
    expect(told).toEqual([['made', { kind: 'session', key: 'neo/new1' }, 'p_1']])
    expect(sock.calls.map((c) => c.method)).toEqual(['session.create'])
    sock.handlers['session.resume'] = () => {
      throw new RpcError(4007, 'session not found')
    }
    for (const id of ['new2', 'new3']) {
      sock.handlers['session.create'] = () => ({ session_id: `rt-${id}`, stored_session_id: id, info: {} })
      sock.emit('reconnected')
      await vi.waitFor(() => expect(told.at(-1)![3]).toBe(id))
    }
    expect(told.slice(1)).toEqual([['renewed', 'neo', 'new1', 'new2'], ['renewed', 'neo', 'new2', 'new3']])
  })

  it('rejects with a readable error when the socket is not live or detached', async () => {
    const { svc, sock } = setup()
    sock.ready = false
    await expect(svc.open('s1', 'default')).rejects.toThrow(CHAT_UNAVAILABLE)
    await expect(svc.create('default')).rejects.toThrow(CHAT_UNAVAILABLE)
    svc.detach()
    await expect(svc.create('default')).rejects.toThrow(CHAT_UNAVAILABLE)
    expect(CHAT_UNAVAILABLE).toBe('⟦chat.unavailable⟧{}')
  })

  it('unknown session is a readable error', async () => {
    const { svc } = setup()
    await expect(svc.open('missing', 'default')).rejects.toThrow('⟦chat.sessionNotFound⟧{}')
  })

  it('status follows the socket and is off when detached', async () => {
    const { svc, sock } = setup()
    const st: string[] = []
    svc.on('status', (s: string) => st.push(s))
    sock.emit('status', 'live')
    expect(svc.status()).toBe('live')
    svc.detach()
    expect(svc.status()).toBe('off')
    expect(st).toEqual(['live', 'off'])
    sock.emit('status', 'live')
    expect(svc.status()).toBe('off')
  })

  it('detach resolves pending chat inbox items', async () => {
    const { svc, sock, store } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1' } })
    expect(store.items()).toHaveLength(1)
    svc.detach()
    expect(store.items()).toEqual([])
  })

  it('sessions lists recent conversations with the exclude filter', async () => {
    const { svc, http } = setup()
    const list = await svc.sessions({})
    expect(http.get).toHaveBeenLastCalledWith('/api/sessions', {
      profile: 'default', order: 'recent', archived: 'exclude', limit: 50, offset: 0,
      exclude_sources: 'cron,cron_output,kanban,subagent,oneshot'
    })
    expect(list).toEqual([
      { id: 'a', title: 'A', preview: 'pa', lastActive: 5, source: 'gui', profile: 'default' },
      { id: 'b', title: null, preview: null, lastActive: 4, source: 'cli', profile: 'default' }
    ])
  })

  it('sessions automatic:true lists bot runs by source', async () => {
    const { svc, http } = setup()
    const list = await svc.sessions({ profile: 'nim', automatic: true, offset: 50 })
    expect(http.get).toHaveBeenLastCalledWith('/api/sessions', {
      profile: 'nim', order: 'recent', archived: 'exclude', limit: 50, offset: 50, sources: 'kanban,cron,subagent'
    })
    // runs carry their start, end and end reason (Runs: ✓/✗, time and duration)
    expect(list[0]).toMatchObject({ id: 'a', startedAt: null, endedAt: null, endReason: null })
  })

  it('sessions with q uses the search endpoint', async () => {
    const { svc, http } = setup()
    const list = await svc.sessions({ profile: 'default', q: 'report' })
    expect(http.get).toHaveBeenLastCalledWith('/api/sessions/search', { q: 'report', profile: 'default', limit: 50 })
    expect(list).toEqual([{ id: 'a', title: 'A', preview: 'result', lastActive: 5, source: 'gui', profile: 'default', origin: 'unknown' }])
  })

  // ---- fix round 1 ----

  it('rendererGone closes every session, releases idle ones, and running ones go to the inbox', async () => {
    const { svc, sock, store, notify, events } = setup({ s1: { source: 'gui', title: 'First' }, s2: { source: 'gui', title: 'Second' } })
    await svc.open('s1', 'default')
    await svc.open('s2', 'default') // rt2
    ev(sock, 'message.start', 'rt2')
    svc.rendererGone()
    events.length = 0
    ev(sock, 'message.delta', 'rt1', { text: 'x' })
    expect(events).toEqual([])
    await expect(svc.submit('s1', 'x')).rejects.toThrow('⟦chat.notOpen⟧{}')
    sock.emit('request', { id: 'srq-7', method: 'approval', params: { session_id: 'rt2' } })
    expect(store.upsertExternal).toHaveBeenCalledWith(expect.objectContaining({ key: 'chat:s2:srq-7', title: 'Second' }))
    expect(notify).toHaveBeenCalledTimes(1)
  })

  describe('per-client open tracking', () => {
    let reqN = 0
    const backgroundApproval = (sock: FakeSocket, runtime = 'rt1') =>
      sock.emit('request', { id: `srq-${++reqN}`, method: 'approval', params: { session_id: runtime } })

    it('a phone claim survives a desktop reload', async () => {
      const { svc, sock, notify } = setup()
      await svc.open('s1', 'default')
      await svc.open('s1', 'default', 'device:a')
      ev(sock, 'message.start', 'rt1')
      svc.clientGone('desktop')
      backgroundApproval(sock)
      expect(notify.mock.calls.map((c) => c[1])).toEqual([true])
    })

    it('the last client leaving closes the session and approvals reach the inbox', async () => {
      const { svc, sock, store, notify } = setup()
      await svc.open('s1', 'default', 'device:a')
      ev(sock, 'message.start', 'rt1')
      svc.clientGone('device:a')
      backgroundApproval(sock)
      expect(store.upsertExternal).toHaveBeenCalledWith(expect.objectContaining({ key: expect.stringMatching(/^chat:s1:srq-/) }))
      expect(notify).toHaveBeenCalledTimes(1)
    })

    it("close from one client does not close another's view", async () => {
      const { svc, sock, notify } = setup()
      await svc.open('s1', 'default')
      await svc.open('s1', 'default', 'device:a')
      ev(sock, 'message.start', 'rt1')
      svc.close('s1', 'device:a')
      backgroundApproval(sock)
      svc.close('s1')
      backgroundApproval(sock)
      expect(notify.mock.calls.map((c) => c[1])).toEqual([true, false])
    })

    it("a failed open rolls back only that client's count", async () => {
      const { svc, sock, http, notify } = setup()
      await svc.open('s1', 'default')
      ev(sock, 'message.start', 'rt1')
      const orig = http.get.getMockImplementation()!
      http.get.mockImplementation(async (...a: [string, Record<string, any>?]) => {
        if (a[0] === '/api/sessions/s1/messages') throw new Error('boom')
        return orig(...a)
      })
      await svc.open('s1', 'default', 'device:a').catch(() => {})
      backgroundApproval(sock)
      svc.close('s1') // desktop was the only viewer left: the session closes
      backgroundApproval(sock)
      expect(notify.mock.calls.map((c) => c[1])).toEqual([true, false]) // the first while the desktop still viewed it
    })

    it('a failed open on an otherwise unviewed session leaves it closed', async () => {
      const { svc, sock, http, notify } = setup()
      const orig = http.get.getMockImplementation()!
      await svc.open('s1', 'default')
      svc.close('s1') // idle: released
      http.get.mockImplementation(async (...a: [string, Record<string, any>?]) => {
        if (a[0] === '/api/sessions/s1/messages') throw new Error('boom')
        return orig(...a)
      })
      sock.handlers['session.resume'] = (p) => ({ session_id: 'rt2', session_key: p.session_id, running: true, open_requests: [] })
      await svc.open('s1', 'default', 'device:a').catch(() => {}) // resumes a running turn, then the transcript fails
      backgroundApproval(sock, 'rt2')
      expect(notify).toHaveBeenCalledTimes(1)
      sock.emit('request', { id: 'srq-pw', method: 'sudo', params: { session_id: 'rt2' } })
      expect(sock.reply).toHaveBeenCalledWith('srq-pw', { value: '' }) // declined: nobody views it
    })
  })

  it('close then reopen while message.complete lands during the metadata GET re-resumes (not deaf)', async () => {
    const { svc, sock, http, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1') // running: mapping kept
    const orig = http.get.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    // gate the metadata GET (the transcript GET now runs in parallel with it)
    http.get.mockImplementation(async (...a: [string, Record<string, any>?]) => {
      if (a[0] === '/api/sessions/s1') await gate
      return orig(...a)
    })
    const reopening = svc.open('s1', 'default')
    await new Promise((r) => setTimeout(r, 0))
    ev(sock, 'message.complete', 'rt1', { status: 'complete' }) // releases the closed record
    release()
    await reopening
    expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(2)
    events.length = 0
    ev(sock, 'message.delta', 'rt2', { text: 'I hear you' })
    expect(events).toEqual([{ storedId: 's1', type: 'message.delta', payload: { text: 'I hear you' }, seq: undefined }])
  })

  it('reconnect keeps known requests (no second notification), notifies only new ids, cancels vanished ones', async () => {
    const { svc, sock, store, notify, events, requests } = setup()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', request_id: 'req-1', command: 'ls' } })
    sock.emit('request', { id: 'srq-2', method: 'approval', params: { session_id: 'rt1', request_id: 'req-2', command: 'pwd' } })
    expect(notify).toHaveBeenCalledTimes(2)
    // realistic legacy open_requests: [{id:'srq-…', method, params}]
    sock.handlers['session.resume'] = () => ({
      session_id: 'rt9',
      running: true,
      open_requests: [
        { id: 'srq-1', method: 'approval', params: { session_id: 'rt9', request_id: 'req-1', command: 'ls' } },
        { id: 'srq-5', method: 'clarify', params: { session_id: 'rt9', questions: [] } },
        { request_id: 'req-x', method: 'approval', params: {} }
      ]
    })
    notify.mockClear()
    store.resolve.mockClear()
    requests.length = 0
    sock.emit('reconnected')
    await vi.waitFor(() => expect(store.items().map((i) => i.key).sort()).toEqual(['chat:s1:srq-1', 'chat:s1:srq-5']), { timeout: 10_000 })
    expect(store.resolve).not.toHaveBeenCalledWith('chat:s1:srq-1')
    expect(store.resolve).toHaveBeenCalledWith('chat:s1:srq-2')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith([expect.objectContaining({ key: 'chat:s1:srq-5' })], false)
    expect(requests.map(([, r]) => r.id)).toEqual(['srq-5'])
    expect(events).toContainEqual(expect.objectContaining({ storedId: 's1', type: 'request.cancel', payload: expect.objectContaining({ id: 'srq-2' }) }))
    expect(events.filter((e) => e.type === 'request.cancel').map((e) => e.payload.id)).toEqual(['srq-2'])
    expect(warn).toHaveBeenCalled()
    // the kept request is still answerable
    svc.respond('srq-1', { choice: 'once' })
    expect(store.resolve).toHaveBeenCalledWith('chat:s1:srq-1')
  })

  it('after a reconnect, closed sessions that are no longer running are released', async () => {
    const { svc, sock, events } = setup()
    await svc.open('s1', 'default')
    ev(sock, 'message.start', 'rt1')
    svc.close('s1')
    sock.emit('reconnected') // resume says running:false
    await vi.waitFor(() => expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(2), { timeout: 10_000 })
    await new Promise((r) => setTimeout(r, 5))
    events.length = 0
    ev(sock, 'message.delta', 'rt2', { text: 'x' })
    expect(events.filter((e) => e.type === 'message.delta')).toEqual([])
  })

  it('concurrent opens of the same session share one resume', async () => {
    const { svc, sock } = setup()
    const [a, b] = await Promise.all([svc.open('s1', 'default'), svc.open('s1', 'default')])
    expect(sock.calls.filter((c) => c.method === 'session.resume')).toHaveLength(1)
    expect(a.storedId).toBe('s1')
    expect(b.storedId).toBe('s1')
  })

  it('respond to an unknown or already handled request rejects', async () => {
    const { svc, sock } = setup()
    expect(() => svc.respond('srq-404', { choice: 'once' })).toThrow('⟦chat.notActive⟧{}')
    expect(sock.reply).not.toHaveBeenCalled()
  })

  // ---- fix round 2: attention ----

  it('open session + attentive renderer: renderer AND inbox item, notified as seen', async () => {
    const attentive = vi.fn(() => true)
    const { svc, sock, store, notify, requests } = setup(undefined, attentive)
    await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', command: 'ls' } })
    expect(requests.map(([k, r]) => [k, r.id])).toEqual([['s1', 'srq-1']])
    expect(attentive).toHaveBeenCalled()
    expect(store.upsertExternal).toHaveBeenCalledWith(expect.objectContaining({ key: 'chat:s1:srq-1', kind: 'chat-approval' }))
    expect(notify.mock.calls).toEqual([[[expect.objectContaining({ key: 'chat:s1:srq-1' })], true]])
  })

  it('open session + inattentive renderer: renderer AND inbox item + notify; respond resolves it', async () => {
    const { svc, sock, store, notify, requests } = setup(undefined, () => false)
    await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', command: 'ls' } })
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', command: 'ls' } }) // duplicate
    expect(requests.map(([k, r]) => [k, r.id])).toEqual([['s1', 'srq-1']])
    expect(store.items()).toEqual([expect.objectContaining({ key: 'chat:s1:srq-1', kind: 'chat-approval', sessionId: 's1' })])
    expect(notify).toHaveBeenCalledTimes(1)
    svc.respond('srq-1', { choice: 'once' })
    expect(sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'once' })
    expect(store.items()).toEqual([])
  })

  it('open session + inattentive renderer: a cancel resolves the inbox item; sudo stays renderer-only', async () => {
    const { svc, sock, store, notify } = setup(undefined, () => false)
    await svc.open('s1', 'default')
    sock.emit('request', { id: 'srq-2', method: 'clarify', params: { session_id: 'rt1', questions: [] } })
    expect(store.items()).toHaveLength(1)
    ev(sock, 'request.cancel', 'rt1', { id: 'srq-2' })
    expect(store.items()).toEqual([])
    sock.emit('request', { id: 'srq-3', method: 'sudo', params: { session_id: 'rt1' } })
    expect(sock.reply).not.toHaveBeenCalled()
    expect(store.items()).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
  })
})


describe('sessionById', () => {
  const svcOf = (get: (path: string, q?: object) => Promise<unknown>) => new ChatService({ get, send: vi.fn() } as never, { items: () => [], upsertExternal: vi.fn(() => true), resolve: vi.fn() })

  it('reads one conversation as the list shows it', async () => {
    const get = vi.fn(async () => ({ id: 's1', title: 'T', source: 'gui', profile: 'nim', started_at: 5, last_activity_at: 9, archived: 0 }))
    expect(await svcOf(get).sessionById('s1', 'nim')).toEqual({ id: 's1', title: 'T', preview: null, lastActive: 9, source: 'gui', profile: 'nim' })
    expect(get).toHaveBeenCalledWith('/api/sessions/s1', { profile: 'nim' })
  })

  it('tells what a conversation goes back to, and that the engine went on with it', async () => {
    const of = (x: object) => svcOf(async () => ({ id: 's1', ...x })).sessionById('s1', 'nim')
    expect(await of({ end_reason: 'compression' })).toMatchObject({ wentOn: true })
    expect(await of({ parent_session_id: 'p', _branched_from: 'p' })).toMatchObject({ origin: { id: 'p', branch: true } })
    // A compressed branch keeps the mark of its first row.
    expect(await of({ parent_session_id: 'b1', _branched_from: 'p' })).toMatchObject({ origin: { id: 'b1', branch: false } })
    expect(await of({ parent_session_id: 'p', _reset_from: 'p' })).not.toHaveProperty('origin')
  })

  it('a deleted, an archived and another one (the engine also takes the beginning of an id) are null; any other trouble rejects', async () => {
    expect(await svcOf(async () => Promise.reject(new EngineHttpError(404, ''))).sessionById('s1', 'nim')).toBeNull()
    expect(await svcOf(async () => ({ id: 's1', archived: 1 })).sessionById('s1', 'nim')).toBeNull()
    expect(await svcOf(async () => ({ id: 's12' })).sessionById('s1', 'nim')).toBeNull()
    expect(await svcOf(async () => ({ id: 's1', archived: 1 })).sessionById('s1', 'nim', { archived: true })).toMatchObject({ id: 's1' })
    await expect(svcOf(async () => Promise.reject(new EngineHttpError(503, ''))).sessionById('s1', 'nim')).rejects.toThrow()
  })
})

describe('session sidebar edits', () => {
  it('renames and pins through PATCH /api/sessions/{id} with the profile in the body', async () => {
    const { svc, http } = setup()
    await svc.updateSession('s1', 'bot1', { title: '  New title  ', pinned: true })
    expect(http.send).toHaveBeenCalledWith('PATCH', '/api/sessions/s1', { profile: 'bot1', title: 'New title', pinned: true })
  })
  it('rejects an empty title and sends nothing for an empty patch', async () => {
    const { svc, http } = setup()
    await expect(svc.updateSession('s1', 'default', { title: '   ' })).rejects.toThrow('⟦common.emptyTitle⟧{}')
    await svc.updateSession('s1', 'default', {})
    expect(http.send).not.toHaveBeenCalled()
  })
  it('deletes through DELETE with the profile as query', async () => {
    const { svc, http } = setup()
    http.send.mockResolvedValueOnce({ ok: true, deleted_ids: ['s0', 's1'] })
    expect(await svc.deleteSession('s1', 'default')).toEqual(['s1', 's0'])
    expect(http.send).toHaveBeenCalledWith('DELETE', '/api/sessions/s1', undefined, { profile: 'default' })
    expect(await svc.deleteSession('s1', 'default')).toEqual(['s1'])
  })
  it('maps a 404 to "not found" and refuses odd ids', async () => {
    const { svc, http } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(404, 'not_found'))
    await expect(svc.deleteSession('s1', 'default')).rejects.toThrow('⟦chat.sessionNotFound⟧{}')
    await expect(svc.deleteSession('../x', 'default')).rejects.toThrow()
  })
  it('passes the pinned flag of listed rows', async () => {
    const { svc, http } = setup()
    http.get.mockResolvedValueOnce({ sessions: [{ id: 'p1', title: 'P', pinned: true, last_active: 1 }, { id: 'p2', title: 'Q', pinned: false }] })
    const rows = await svc.sessions({})
    expect(rows[0].pinned).toBe(true)
    expect(rows[1].pinned).toBeUndefined()
  })
})

describe('runningTurns (29: restart asks while a bot works)', () => {
  it('runningTurns counts running sessions', async () => {
    const { svc, sock } = setup({ s1: { source: 'gui' }, s2: { source: 'gui' } })
    expect(svc.runningTurns()).toBe(0)
    await svc.open('s1', 'default')
    await svc.open('s2', 'default')
    expect(svc.runningTurns()).toBe(0)
    ev(sock, 'message.start', 'rt1')
    ev(sock, 'message.start', 'rt2')
    expect(svc.runningTurns()).toBe(2)
    ev(sock, 'message.complete', 'rt1')
    expect(svc.runningTurns()).toBe(1)
  })

  it('a message that the engine took counts before its turn begins, also when its viewer left at once', async () => {
    const { svc, sock } = setup({ s1: { source: 'gui' } })
    await svc.open('s1', 'default')
    await svc.submit('s1', 'x')
    svc.close('s1')
    expect(svc.runningTurns()).toBe(1)
    ev(sock, 'message.start', 'rt1')
    expect(svc.runningTurns()).toBe(1)
    ev(sock, 'message.complete', 'rt1')
    expect(svc.runningTurns()).toBe(0)
  })

  it('an error instead of the turn ends it', async () => {
    const { svc, sock } = setup({ s1: { source: 'gui' } })
    await svc.open('s1', 'default')
    await svc.submit('s1', 'x')
    ev(sock, 'error', 'rt1')
    expect(svc.runningTurns()).toBe(0)
  })
})

describe('ChatService and shares', () => {
  const SHARE = 'share-0123456789abcdef'
  const mk = () => {
    const http = mkHttp({ g1: { source: 'gui', profile: SHARE }, s1: { source: 'gui' } })
    const svc = new ChatService(http, mkStore(), { mediaNote: false, profileDir: (p) => `/home/profiles/${p}` })
    const sock = new FakeSocket()
    sock.handlers['session.resume'] = (p) => ({ session_id: `rt-${p.session_id}`, session_key: p.session_id, running: false, open_requests: [] })
    sock.handlers['session.create'] = () => ({ session_id: 'rt9', stored_session_id: 'new1', info: {} })
    sock.handlers['slash.exec'] = () => ({ output: 'x' })
    svc.attach(sock, vi.fn())
    return { svc, sock }
  }

  it('a slash command in a share is refused before anything is called', async () => {
    const { svc, sock } = mk()
    await svc.open('g1', SHARE)
    const before = sock.calls.length
    await expect(svc.slash('g1', '/usage')).rejects.toThrow(/sharing\.noSlash/)
    expect(sock.calls.length).toBe(before)
  })

  it('a slash command of an owner bot, even one called share-anna, still runs', async () => {
    const { svc, sock } = mk()
    await svc.open('s1', 'share-anna')
    expect(await svc.slash('s1', '/usage')).toMatchObject({ kind: 'output' })
    expect(sock.calls.at(-1)?.method).toBe('slash.exec')
  })

  it('create in a share always gets the empty engine-cwd, whatever the caller gave', async () => {
    const { svc, sock } = mk()
    await svc.create(SHARE, undefined, undefined, '/Users/anna/secret', 'guest:1', { guest: SHARE })
    expect(sock.calls.at(-1)).toMatchObject({ method: 'session.create', params: { profile: SHARE, cwd: `/home/profiles/${SHARE}/engine-cwd` } })
    await svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
    expect(sock.calls.at(-1)?.params.cwd).toBe(`/home/profiles/${SHARE}/engine-cwd`)
    await svc.create('share-anna', undefined, undefined, '/x')
    expect(sock.calls.at(-1)?.params.cwd).toBe('/x')
    await svc.create('kira')
    expect(sock.calls.at(-1)?.params).not.toHaveProperty('cwd')
  })

  it('a temp share session made again after a reconnect also gets engine-cwd', async () => {
    const { svc, sock } = mk()
    sock.handlers['session.resume'] = () => {
      throw new RpcError(4007, 'not found')
    }
    await svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
    sock.calls.length = 0
    sock.emit('closed')
    await (svc as any).resumeOne(sock, [...(svc as any).records.values()][0], new Set(), false)
    expect(sock.calls.find((c) => c.method === 'session.create')?.params.cwd).toBe(`/home/profiles/${SHARE}/engine-cwd`)
  })
})

describe("ChatService and a guest's conversation", () => {
  const SHARE = 'share-0123456789abcdef'
  const known = { guestName: 'Anna', botName: 'Kira' }
  const flush = () => new Promise((r) => setTimeout(r, 0))

  function mk(share: ((p: string) => typeof known | null) | undefined = () => known) {
    const http = mkHttp({ g1: { source: 'gui', title: 'Letter', profile: SHARE }, g2: { source: 'gui', profile: SHARE }, s1: { source: 'gui', title: 'First' } })
    const store = mkStore()
    const svc = new ChatService(http, store, { mediaNote: false, isRendererAttentive: () => true, profileDir: (p) => `/p/${p}`, share })
    const sock = new FakeSocket()
    sock.handlers['session.resume'] = (p) => ({ session_id: `rt-${p.session_id}`, session_key: p.session_id, running: false, open_requests: [] })
    sock.handlers['session.create'] = () => ({ session_id: 'rt-new1', stored_session_id: 'new1', info: {} })
    sock.handlers['session.steer'] = () => ({ status: 'queued' })
    sock.handlers['session.active_list'] = () => ({ sessions: [] })
    sock.handlers['session.close'] = () => ({ closed: true })
    sock.handlers['prompt.submit'] = () => ({ status: 'streaming' })
    const notify = vi.fn()
    svc.attach(sock, notify)
    const settled: [string, string][] = []
    svc.on('settled', (s: string, r: string) => settled.push([s, r]))
    const seen: any[] = []
    svc.on('request', (_s: string, r: any) => seen.push(r))
    const events: ChatEvent[] = []
    svc.on('event', (e: ChatEvent) => events.push(e))
    return { http, store, svc, sock, notify, settled, seen, events }
  }
  const approval = (id = 'srq-1', runtime = 'rt-g1', extra: object = {}) => ({
    id, method: 'approval', params: { session_id: runtime, request_id: `q-${id}`, command: 'rm x', description: 'Delete it', pattern_key: 'recursive delete', pattern_keys: ['recursive delete'], choices: ['once', 'session', 'always', 'deny'], allow_session: true, allow_permanent: true, ...extra }
  })
  const ids = (x: { store: { items(): InboxItem[] } }) => x.store.items().map((i) => i.requestId)

  it('an approval waits in the inbox with the guest, and notifies also when the owner is looking', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval())
    expect(t.store.items()).toEqual([
      expect.objectContaining({ kind: 'chat-approval', who: SHARE, sessionId: 'g1', requestId: 'srq-1', guest: { name: 'Anna', bot: 'Kira' }, summary: 'Delete it', request: { method: 'approval', choices: ['once', 'deny'], asked: [{ kind: 'command', text: 'rm x' }, { kind: 'reason', text: 'Delete it' }] } })
    ])
    expect(t.notify).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an unknown one', () => null],
    ['a lookup that throws', () => { throw new Error('x') }],
    ['no lookup', undefined]
  ])('%s: the strict rules, and the profile as the name', async (_n, share) => {
    const t = mk()
    ;(t.svc as any).share = share
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval())
    expect(t.store.items()[0]).toMatchObject({ guest: { name: SHARE, bot: SHARE }, request: { choices: ['once', 'deny'] } })
    expect(() => t.svc.respond('srq-1', { choice: 'always' })).toThrow(/sharing\.onceOnly/)
  })

  it('a store that cannot be written does not keep the notification back', async () => {
    const t = mk()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.store.upsertExternal.mockImplementationOnce(() => { throw new Error('disk full') })
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval())
    expect(t.notify).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })

  it('every viewer is offered once and deny only, also when the request is listed again', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval())
    const narrow = { choices: ['once', 'deny'], allow_session: false, allow_permanent: false, command: 'rm x' }
    expect(t.seen[0].params).toMatchObject(narrow)
    // the card in the chat names them
    expect(t.seen[0].params.guest).toEqual({ name: 'Anna', bot: 'Kira' })
    t.sock.handlers['session.resume'] = () => ({ session_id: 'rt-g1b', running: true, open_requests: [approval('srq-1', 'rt-g1b')] })
    t.sock.emit('reconnected')
    await flush()
    expect((await t.svc.open('g1', SHARE, 'device:d1')).pending).toEqual([{ id: 'srq-1', method: 'approval', params: expect.objectContaining(narrow) }])
    expect(t.notify).toHaveBeenCalledTimes(1)
    expect(() => t.svc.respond('srq-1', { choice: 'session' })).toThrow(/sharing\.onceOnly/)
  })

  it.each([{ choice: 'session' }, { choice: 'always' }, { choice: ' Always ' }, { choice: ['once'] }, { choice: 'yes' }, { answers: { q: 'x' }, choice: 'always' }])(
    'respond refuses %j, and the request stays open to be answered', async (result) => {
      const t = mk()
      await t.svc.open('g1', SHARE)
      t.sock.emit('request', approval())
      expect(() => t.svc.respond('srq-1', result)).toThrow(/sharing\.onceOnly/)
      expect(t.sock.reply).not.toHaveBeenCalled()
      expect(ids(t)).toEqual(['srq-1'])
      t.svc.respond('srq-1', { choice: 'once' })
      expect(t.sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'once' })
      expect(ids(t)).toEqual([])
    })

  it('nothing but the choice goes out: `all` would let every waiting command through', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval('srq-1'))
    t.sock.emit('request', approval('srq-2'))
    t.sock.emit('request', approval('srq-3'))
    t.svc.respond('srq-1', { choice: 'once', all: true, reason: 'x' })
    t.svc.respond('srq-2', { choice: 'deny', all: true })
    t.svc.respond('srq-3', {})
    expect(t.sock.reply.mock.calls).toEqual([['srq-1', { choice: 'once' }], ['srq-2', { choice: 'deny' }], ['srq-3', { choice: 'deny' }]])
  })

  it('a folder or a site, where the engine takes `once` as lasting, can only be refused', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval('srq-1', 'rt-g1', { kind: 'access', path: '/x' }))
    expect(t.store.items()[0].request?.choices).toEqual(['deny'])
    expect(() => t.svc.respond('srq-1', { choice: 'once' })).toThrow(/sharing\.onceOnly/)
    t.svc.respond('srq-1', { choice: 'deny' })
    expect(t.sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'deny' })
  })

  it('the item says which guest it is, and why it can only be refused', async () => {
    const t = mk(() => ({ ...known, guestId: 'g7' }))
    await t.svc.open('g1', SHARE, 'guest:1', { guest: SHARE })
    t.sock.emit('request', approval('srq-1', 'rt-g1', { kind: 'access', path: '/x' }))
    expect(t.store.items()[0]).toMatchObject({ guest: { id: 'g7', name: 'Anna', bot: 'Kira' }, request: { choices: ['deny'], refuseOnly: true } })
  })

  it('a question is the guest\'s alone: nothing of it reaches the owner, whose answer is refused', async () => {
    const t = mk()
    const asked: any[] = []
    t.svc.on('guestRequest', (id: string, r: any) => asked.push([id, r.id]))
    await t.svc.open('g1', SHARE, 'guest:1', { guest: SHARE })
    const q = { id: 'srq-c', method: 'clarify', params: { session_id: 'rt-g1', questions: [{ qid: 'q', question: '?' }] } }
    t.sock.emit('request', q)
    expect(t.store.items()).toEqual([])
    expect(t.notify).not.toHaveBeenCalled()
    expect(t.seen).toEqual([])
    expect(asked).toEqual([['g1', 'srq-c']])
    const [owner, guest] = await Promise.all([t.svc.open('g1', SHARE), t.svc.open('g1', SHARE, 'guest:1', { guest: SHARE })])
    expect(owner.pending).toEqual([])
    expect(guest.pending.map((r) => r.id)).toEqual(['srq-c'])
    const answer = { answers: { q: 'x' }, outcome: 'submitted' }
    for (const o of [undefined, {}, { guest: 'share-fedcba9876543210' }, { guest: '' }]) expect(() => t.svc.respond('srq-c', answer, o)).toThrow(/sharing\.guestChat/)
    expect(t.sock.reply).not.toHaveBeenCalled()
    t.svc.respond('srq-c', answer, { guest: SHARE })
    expect(t.sock.reply).toHaveBeenCalledWith('srq-c', answer)
    expect(t.settled).toEqual([['g1', 'srq-c']])
  })

  it('an approval is never the guest\'s to answer, nor anything of the owner\'s own', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    await t.svc.open('s1', 'default')
    t.sock.emit('request', approval())
    t.sock.emit('request', { id: 'srq-c', method: 'clarify', params: { session_id: 'rt-s1', questions: [] } })
    expect(() => t.svc.respond('srq-1', { choice: 'once' }, { guest: SHARE })).toThrow(/sharing\.guestChat/)
    expect(() => t.svc.respond('srq-c', { answers: {} }, { guest: SHARE })).toThrow(/sharing\.guestChat/)
    expect(t.sock.reply).not.toHaveBeenCalled()
    expect(ids(t)).toEqual(['srq-1', 'srq-c'])
    t.svc.respond('srq-1', { choice: 'once' })
    t.svc.respond('srq-c', { answers: {} })
    expect(t.sock.reply).toHaveBeenCalledTimes(2)
  })

  it('nothing of what is asked can hide: the item and the card show the same visible text, the engine gets only the choice', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval('srq-1', 'rt-g1', { command: 'ls‮\nx', description: 'd​', tool_name: 'term⁦', args: { a: '\u0007' } }))
    const asked = [{ kind: 'tool', text: 'term\\u2066' }, { kind: 'command', text: 'ls\\u202E⏎\nx' }, { kind: 'argument', name: 'a', text: '\\u0007' }, { kind: 'reason', text: 'd\\u200B' }]
    expect(t.store.items()[0]).toMatchObject({ summary: 'd\\u200B', request: { asked } })
    expect(t.store.items()[0].request).not.toHaveProperty('cut')
    expect(t.seen[0].params).toMatchObject({ asked, command: 'ls\\u202E⏎\nx', description: 'd\\u200B', tool_name: 'term\\u2066' })
    t.svc.respond('srq-1', { choice: 'deny' })
    expect(t.sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'deny' })
    ev(t.sock, 'session.title', 'rt-g1', { title: 'a‮b' })
    t.sock.emit('request', approval('srq-2'))
    expect(t.store.items()[0].title).toBe('a\\u202Eb')
    await t.svc.open('s1', 'default')
    t.sock.emit('request', approval('srq-3', 'rt-s1', { command: 'ls‮' }))
    expect(t.store.items()[1].request).not.toHaveProperty('asked')
    expect(t.seen.at(-1).params.command).toBe('ls‮')
  })

  it('what inbox cannot show whole is allowed only from where it is', async () => {
    const t = mk()
    const actions = new InboxActions({ send: vi.fn() } as never, { close: vi.fn() } as never, t.svc)
    await t.svc.open('g1', SHARE)
    for (const id of ['srq-1', 'srq-2']) t.sock.emit('request', approval(id, 'rt-g1', { command: 'x'.repeat(4001) }))
    const [item, other] = t.store.items()
    expect(item.request).toMatchObject({ cut: true, choices: ['deny'], asked: [{ kind: 'command', text: 'x'.repeat(4000) }] })
    expect(t.seen[0].params).toMatchObject({ choices: ['once', 'deny'], asked: [{ text: 'x'.repeat(4001) }, { text: 'Delete it' }] })
    for (const whole of [undefined, false, 'yes']) expect(() => t.svc.respond('srq-1', { choice: 'once', whole })).toThrow(/sharing\.openToAllow/)
    expect(t.sock.reply).not.toHaveBeenCalled()
    t.svc.respond('srq-1', { choice: 'once', whole: true })
    expect(t.sock.reply).toHaveBeenLastCalledWith('srq-1', { choice: 'once' })
    await actions.closeWithoutAnswer(other)
    expect(t.sock.reply).toHaveBeenLastCalledWith('srq-2', { choice: 'deny' })
  })

  it('what is not of a kind that shows all of it can only be refused, everywhere', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval('srq-1', 'rt-g1', { command: '<write to SOUL.md>', pattern_key: 'protected_instruction_file', pattern_keys: ['protected_instruction_file'] }))
    t.sock.emit('request', approval('srq-2', 'rt-g1', { pattern_key: undefined, pattern_keys: undefined }))
    for (const n of [0, 1]) {
      expect(t.store.items()[n].request).toMatchObject({ choices: ['deny'], hidden: true })
      expect(t.seen[n].params).toMatchObject({ choices: ['deny'], hidden: true })
    }
    expect(() => t.svc.respond('srq-1', { choice: 'once', whole: true })).toThrow(/sharing\.onceOnly/)
    await t.svc.open('s1', 'default')
    t.sock.emit('request', approval('srq-3', 'rt-s1', { pattern_key: 'plugin_rule:x', pattern_keys: ['plugin_rule:x'] }))
    expect(t.store.items()[2].request?.choices).toEqual(['once', 'session', 'always', 'deny'])
  })

  it('what the engine itself masked can only be refused, everywhere', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval('srq-1', 'rt-g1', { command: ": '[REDACTED PRIVATE KEY]'" }))
    expect(t.store.items()[0].request).toMatchObject({ choices: ['deny'], hidden: true })
    expect(t.seen[0].params).toMatchObject({ choices: ['deny'], hidden: true })
    expect(() => t.svc.respond('srq-1', { choice: 'once', whole: true })).toThrow(/sharing\.onceOnly/)
  })

  it('the owner gets it read-only, the guest does not, also when both open it at once', async () => {
    const t = mk()
    const [owner, guest] = await Promise.all([t.svc.open('g1', 'default'), t.svc.open('g1', SHARE, 'guest:1', { guest: SHARE })])
    expect([owner.readOnly, guest.readOnly]).toEqual(['guest', false])
    expect((await t.svc.open('s1', 'default')).readOnly).toBe(false)
    await expect(t.svc.open('g2', SHARE, 'guest:1', { guest: 'share-fedcba9876543210' })).rejects.toThrow(/sharing\.guestChat/)
  })

  it('only its guest begins one', async () => {
    const t = mk()
    for (const p of [SHARE, ` ${SHARE.toUpperCase()}`]) await expect(t.svc.create(p)).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: 'share-fedcba9876543210' })).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.create('kira', undefined, undefined, undefined, 'guest:1', { guest: 'kira' })).rejects.toThrow(/sharing\.guestChat/)
    expect(t.sock.calls).toEqual([])
    expect((await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })).readOnly).toBe(false)
  })

  it.each(['sudo', 'secret', 'vault.unlock_prompt', 'vault.save_login', 'vault.code', 'vault.new'])('%s is declined at once in an open session', async (method) => {
    const t = mk()
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', { id: 'srq-v', method, params: { session_id: 'rt-g1' } })
    expect(t.sock.reply).toHaveBeenCalledWith('srq-v', { value: '' })
    expect(t.seen).toEqual([])
    expect(t.store.items()).toEqual([])
    expect((await t.svc.open('g1', SHARE)).pending).toEqual([])
  })

  it("the owner reads it, but cannot write into it or change it", async () => {
    const t = mk()
    expect((await t.svc.open('g1', SHARE)).rows).toHaveLength(3)
    const before = t.sock.calls.length
    await expect(t.svc.submit('g1', 'hello')).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.submit('g1', 'hello', [], {})).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.steer('g1', 'hello')).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.slash('g1', '/yolo')).rejects.toThrow(/sharing\.noSlash/)
    await expect(t.svc.updateSession('g1', SHARE, { title: 'x' })).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.updateSession('g1', 'default', { title: 'x' })).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.deleteSession('g1', SHARE)).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.deleteSession('g2', SHARE.toUpperCase())).rejects.toThrow(/sharing\.guestChat/)
    expect(t.sock.calls.length).toBe(before)
    expect(t.http.send).not.toHaveBeenCalled()
  })

  it('opening it under another profile does not make it the owner\'s', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    await t.svc.open('g1', 'default').catch(() => {})
    await expect(t.svc.submit('g1', 'hello')).rejects.toThrow(/sharing\.guestChat/)
    await t.svc.open('g2', ` ${SHARE.toUpperCase()}`)
    await expect(t.svc.submit('g2', 'hello')).rejects.toThrow(/sharing\.guestChat/)
  })

  it("the guest writes into it, and only into a guest's", async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    await t.svc.open('s1', 'default')
    expect(await t.svc.submit('g1', 'hello', undefined, { guest: SHARE })).toEqual({ status: 'streaming' })
    expect(await t.svc.steer('g1', 'more', { guest: SHARE })).toEqual({ status: 'queued' })
    await expect(t.svc.submit('s1', 'hello', undefined, { guest: SHARE })).rejects.toThrow(/sharing\.guestChat/)
    await expect(t.svc.steer('s1', 'hello', { guest: SHARE })).rejects.toThrow(/sharing\.guestChat/)
    for (const guest of ['share-fedcba9876543210', '']) {
      await expect(t.svc.submit('g1', 'hello', undefined, { guest })).rejects.toThrow(/sharing\.guestChat/)
      await expect(t.svc.steer('g1', 'hello', { guest })).rejects.toThrow(/sharing\.guestChat/)
    }
  })

  it('an approval reaches the owner after the guest left, even when the turn had not started yet', async () => {
    const t = mk()
    await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
    let answer!: (v: unknown) => void
    t.sock.handlers['prompt.submit'] = () => new Promise((r) => (answer = r))
    const p = t.svc.submit('new1', 'hello', undefined, { guest: SHARE })
    await flush()
    t.svc.clientGone('guest:1')
    answer({ status: 'streaming' })
    await p
    ev(t.sock, 'message.start', 'rt-new1')
    t.sock.emit('request', approval('srq-1', 'rt-new1'))
    expect(ids(t)).toEqual(['srq-1'])
    t.svc.respond('srq-1', { choice: 'once' })
    expect(t.sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'once' })
  })

  it('an approval of a turn that a background job starts after the guest left reaches the owner', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    ev(t.sock, 'message.start', 'rt-g1')
    t.svc.close('g1', 'guest:1')
    ev(t.sock, 'message.complete', 'rt-g1')
    ev(t.sock, 'message.start', 'rt-g1')
    t.sock.emit('request', approval())
    expect(ids(t)).toEqual(['srq-1'])
  })

  it('after a reconnect an idle conversation nobody views is let go, without a call', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    t.svc.close('g1', 'guest:1')
    t.sock.calls.length = 0
    t.sock.emit('reconnected')
    await flush()
    expect(t.sock.calls).toEqual([])
    expect((t.svc as any).records.size).toBe(0)
  })

  it.each([
    ['it runs', (t: any) => ev(t.sock, 'message.start', 'rt-g1')],
    ['a request is open', (t: any) => t.sock.emit('request', approval())]
  ])('after a reconnect one nobody views is resumed when %s', async (_n, make) => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    make(t)
    t.svc.close('g1', 'guest:1')
    t.sock.calls.length = 0
    t.sock.emit('reconnected')
    await flush()
    expect(t.sock.calls.map((c) => c.method)).toEqual(['session.resume'])
  })

  it("after a reconnect the owner's conversations come first, and do not wait for a guest's", async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    await t.svc.open('s1', 'default')
    t.sock.calls.length = 0
    const ok = t.sock.handlers['session.resume']
    let go!: () => void
    t.sock.handlers['session.resume'] = (p) => (p.session_id === 'g1' ? new Promise((r) => (go = () => r(ok(p)))) : ok(p))
    t.sock.emit('reconnected')
    await flush()
    expect(t.sock.calls.map((c) => c.params.session_id)).toEqual(['s1', 'g1'])
    expect(await t.svc.submit('s1', 'x')).toEqual({ status: 'streaming' })
    let sent = false
    const p = t.svc.submit('g1', 'x', undefined, { guest: SHARE }).then(() => (sent = true))
    await flush()
    expect(sent).toBe(false)
    go()
    await p
  })

  it('the inbox closing it and the screen hold refuse it; talking it over opens it', async () => {
    const t = mk()
    const actions = new InboxActions({ send: vi.fn() } as never, { close: vi.fn() } as never, t.svc)
    const talk = new DiscussionService({ chat: t.svc, userData: '/nonexistent', taskDetail: vi.fn() })
    await t.svc.open('g1', SHARE)
    t.sock.emit('request', approval())
    expect(await talk.open(t.store.items()[0])).toEqual({ storedId: 'g1', profile: SHARE })
    await actions.closeWithoutAnswer(t.store.items()[0])
    expect(t.sock.reply).toHaveBeenLastCalledWith('srq-1', { choice: 'deny' })
    const hold = new ScreenHold()
    hold.set(SHARE, true)
    watchApprovals(t.svc, hold)
    t.sock.emit('request', approval('srq-2', 'rt-g1', { tool_name: 'computer_use' }))
    expect(t.sock.reply).toHaveBeenLastCalledWith('srq-2', { choice: 'deny' })
    expect(ids(t)).toEqual([])
    hold.dispose()
  })

  it('a first message that fails after the guest left leaves nothing behind', async () => {
    const t = mk()
    await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
    let fail!: (e: Error) => void
    t.sock.handlers['prompt.submit'] = () => new Promise((_, r) => (fail = r))
    const p = t.svc.submit('new1', 'hello', undefined, { guest: SHARE })
    p.catch(() => {})
    await flush()
    t.svc.clientGone('guest:1')
    fail(new RpcError(5000, 'x'))
    await expect(p).rejects.toThrow()
    expect((t.svc as any).records.size).toBe(0)
  })

  it('a temporary one is dropped when the guest leaves', async () => {
    const t = mk()
    await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
    t.svc.clientGone('guest:1')
    expect((t.svc as any).records.size).toBe(0)
  })

  describe('leaving the engine too', () => {
    const closed = (t: any) => t.sock.calls.filter((c: any) => c.method === 'session.close').map((c: any) => c.params.session_id)
    const listed = (t: any, status: string) => (t.sock.handlers['session.active_list'] = () => ({ sessions: [{ id: 'rt-g1', status }, { id: 'rt-new1', status }] }))

    it('one that was never written into, as soon as nobody looks at it', async () => {
      const t = mk()
      await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
      await t.svc.open('new1', SHARE)
      t.svc.close('new1', 'guest:1')
      await flush()
      expect(closed(t)).toEqual([])
      t.svc.clientGone('desktop')
      await flush()
      expect(closed(t)).toEqual(['rt-new1'])
    })
    it('not the owner’s', async () => {
      const t = mk()
      await t.svc.create('default')
      t.svc.close('new1')
      await t.svc.open('s1')
      t.svc.close('s1')
      await flush()
      expect(closed(t)).toEqual([])
    })
    it('not one whose first message may have arrived', async () => {
      const t = mk()
      listed(t, 'idle')
      await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
      t.sock.handlers['prompt.submit'] = () => { throw new SocketClosedError() }
      await t.svc.submit('new1', 'x', [], { guest: SHARE }).catch(() => {})
      t.svc.clientGone('guest:1')
      await flush()
      expect(closed(t)).toEqual([])
    })
    it('not one with messages, whose background jobs that would end', async () => {
      const t = mk()
      listed(t, 'idle')
      await t.svc.open('g1', SHARE, 'guest:1')
      t.svc.close('g1', 'guest:1')
      await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
      await t.svc.submit('new1', 'x', [], { guest: SHARE })
      t.svc.clientGone('guest:1')
      t.sock.emit('reconnected')
      await flush()
      expect(closed(t)).toEqual([])
    })
    it('one that was let go of while it was resumed', async () => {
      const t = mk()
      await t.svc.create(SHARE, undefined, undefined, undefined, 'guest:1', { guest: SHARE })
      let go!: (v: unknown) => void
      t.sock.handlers['session.resume'] = () => new Promise((r) => (go = r))
      t.sock.emit('reconnected')
      await flush()
      t.svc.clientGone('guest:1')
      go({ session_id: 'rt-g1' })
      await flush()
      expect(closed(t)).toContain('rt-g1')
    })
  })

  it('one that may not go on is not resumed, after a reconnect nor when the owner opens it', async () => {
    const t = mk()
    t.svc.guestGoesOn = () => false
    expect((await t.svc.open('g2', SHARE)).rows).toHaveLength(3)
    expect(t.sock.calls).toEqual([])
    t.svc.guestGoesOn = () => true
    await t.svc.open('g1', SHARE, 'guest:1')
    await t.svc.open('s1')
    t.svc.guestGoesOn = () => false
    t.sock.calls.length = 0
    t.sock.emit('reconnected')
    await flush()
    t.sock.emit('event', { type: 'session.reclaimed', session_id: '', payload: { session_id: 'rt-g1' } })
    await flush()
    expect(t.sock.calls.map((c) => c.params.session_id)).toEqual(['s1'])
    expect((await t.svc.older('g1', 0)).rows).toHaveLength(3)
    expect((await t.svc.open('g1', SHARE, 'guest:1', { guest: SHARE })).readOnly).toBe('automatic')
  })

  it('nor when the engine lets go of it', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    t.svc.guestGoesOn = () => false
    t.sock.calls.length = 0
    t.sock.emit('event', { type: 'session.reclaimed', session_id: '', payload: { session_id: 'rt-g1' } })
    await flush()
    expect(t.sock.calls).toEqual([])
    expect((await t.svc.older('g1', 0)).rows).toHaveLength(3)
  })

  it.each([
    ['the engine refuses it', () => { throw new RpcError(5000, 'x') }, true],
    ['it is cut off', () => { throw new SocketClosedError() }, undefined],
    ['no answer comes', () => { throw new RpcError(-32000, 'timeout') }, undefined]
  ])('whether a message surely did not arrive: %s', async (_n, how, not) => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    t.sock.handlers['prompt.submit'] = how
    t.sock.handlers['session.steer'] = how
    for (const p of [t.svc.submit('g1', 'x', [], { guest: SHARE }), t.svc.steer('g1', 'x', { guest: SHARE })]) expect((await p.catch((e) => e)).notSent).toBe(not)
    t.sock.ready = false
    expect((await t.svc.submit('g1', 'x', [], { guest: SHARE }).catch((e) => e)).notSent).toBe(true)
  })

  it('a waiting approval stays while the guest is away, and goes when the engine withdraws it', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    ev(t.sock, 'message.start', 'rt-g1')
    t.sock.emit('request', approval())
    t.svc.clientGone('guest:1')
    expect(ids(t)).toEqual(['srq-1'])
    ev(t.sock, 'request.cancel', 'rt-g1', { id: 'srq-1', method: 'approval', reason: 'timeout' })
    expect(ids(t)).toEqual([])
    expect(t.settled).toEqual([['g1', 'srq-1']])
  })

  it('a connection that drops again while it resumes loses no conversation', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    ev(t.sock, 'message.start', 'rt-g1')
    t.sock.emit('request', approval())
    t.sock.handlers['session.resume'] = () => { throw new SocketClosedError() }
    t.sock.emit('reconnected')
    await flush()
    expect(ids(t)).toEqual(['srq-1'])
    t.sock.handlers['session.resume'] = () => ({ session_id: 'rt-x', running: true, open_requests: [approval('srq-1', 'rt-x'), approval('srq-2', 'rt-x')] })
    t.sock.emit('reconnected')
    await flush()
    expect(ids(t)).toEqual(['srq-1', 'srq-2'])
    expect(t.notify).toHaveBeenCalledTimes(2)
    expect(t.events.filter((e) => e.type === 'error')).toEqual([])
  })

  it('a conversation whose resume was cut off is resumed when it is opened again', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    const ok = t.sock.handlers['session.resume']
    t.sock.handlers['session.resume'] = () => { throw new SocketClosedError() }
    t.sock.emit('reconnected')
    await flush()
    t.sock.handlers['session.resume'] = ok
    t.sock.calls.length = 0
    await t.svc.open('g1', SHARE, 'guest:2')
    expect(t.sock.calls.map((c) => c.method)).toEqual(['session.resume'])
  })

  it('after the engine reclaims it: the old approval is gone, the next one comes', async () => {
    const t = mk()
    await t.svc.open('g1', SHARE, 'guest:1')
    ev(t.sock, 'message.start', 'rt-g1')
    t.sock.emit('request', approval())
    t.sock.handlers['session.resume'] = () => ({ session_id: 'rt-x', running: false, open_requests: [] })
    ev(t.sock, 'session.reclaimed', '', { session_id: 'rt-g1' })
    await flush()
    expect(t.settled).toEqual([['g1', 'srq-1']])
    ev(t.sock, 'message.start', 'rt-x')
    t.sock.emit('request', approval('srq-2', 'rt-x'))
    expect(ids(t)).toEqual(['srq-2'])
    expect(t.notify).toHaveBeenCalledTimes(2)
  })

  it("settled: answered, cancelled, dropped at sign-out; also in the owner's own sessions", async () => {
    const t = mk()
    await t.svc.open('s1', 'default')
    for (const n of [1, 2, 3]) t.sock.emit('request', approval(`srq-${n}`, 'rt-s1'))
    t.svc.on('settled', () => { throw new Error('consumer') })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.svc.respond('srq-1', { choice: 'always' })
    ev(t.sock, 'approval.cancelled', 'rt-s1', { request_ids: ['q-srq-2'] })
    t.svc.detach()
    expect(t.settled).toEqual([['s1', 'srq-1'], ['s1', 'srq-2'], ['s1', 'srq-3']])
    err.mockRestore()
  })

  it("the owner's own bots, even one called share-anna, are as before", async () => {
    const t = mk()
    for (const profile of ['default', 'share-anna']) {
      await t.svc.open('s1', profile)
      expect(await t.svc.submit('s1', 'x')).toEqual({ status: 'streaming' })
      await t.svc.steer('s1', 'x')
      await t.svc.updateSession('s1', profile, { title: 'x' })
      await t.svc.deleteSession('s1', profile)
      t.sock.emit('request', approval(`srq-${profile}`, 'rt-s1'))
      expect(t.store.items().at(-1)).not.toHaveProperty('guest')
      expect(t.store.items().at(-1)?.request?.choices).toEqual(['once', 'session', 'always', 'deny'])
      t.svc.respond(`srq-${profile}`, { choice: 'always', all: true })
      expect(t.sock.reply).toHaveBeenLastCalledWith(`srq-${profile}`, { choice: 'always', all: true })
      t.sock.emit('request', { id: `sudo-${profile}`, method: 'sudo', params: { session_id: 'rt-s1' } })
      expect(t.seen.at(-1).id).toBe(`sudo-${profile}`)
      t.svc.respond(`sudo-${profile}`, { value: 'x' })
      ev(t.sock, 'message.complete', 'rt-s1')
      t.svc.close('s1')
      expect((t.svc as any).records.size).toBe(0)
    }
    expect(t.notify.mock.calls.map((c) => c[1])).toEqual([true, true])
    t.sock.calls.length = 0
    t.sock.emit('reconnected')
    await flush()
    expect(t.sock.calls).toEqual([])
  })
})
