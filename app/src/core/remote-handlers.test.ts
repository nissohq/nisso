// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../shared/ipc'
import { REMOTE_POLICY } from '../shared/remote'
import { InboxStore } from '../main/inbox/store'
import { StateFile } from '../main/state-file'
import { headlessHandlers, MAC_ONLY_REMOTE, remoteHandlers } from './remote-handlers'
import type { CoreServices } from './services'
import { ChatService } from '../main/chat/service'
import { createCronAdmin } from '../main/admin/cron'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const fakeCore = (o: Partial<CoreServices> = {}): CoreServices => ({ http: {}, ...o }) as unknown as CoreServices

describe('remoteHandlers', () => {
  it('covers every remote channel or lists it as mac-only', () => {
    const table = remoteHandlers(fakeCore())
    const remote = Object.entries(REMOTE_POLICY).filter(([, p]) => p === 'remote').map(([k]) => k)
    const missing = remote.filter((k) => !(IPC[k as keyof typeof IPC] in table) && !(k in MAC_ONLY_REMOTE))
    expect(missing).toEqual([])
    // Nothing is listed twice, and every mac-only entry is a real remote channel with a reason.
    for (const [k, why] of Object.entries(MAC_ONLY_REMOTE)) {
      expect(REMOTE_POLICY[k], k).toBe('remote')
      expect(IPC[k as keyof typeof IPC] in table, k).toBe(false)
      expect(why.trim(), k).not.toBe('')
    }
    // The table serves only remote channels: nothing denied or client-only slips through.
    const byChannel = new Map(Object.entries(IPC).map(([k, ch]) => [ch as string, k]))
    for (const ch of Object.keys(table)) expect(REMOTE_POLICY[byChannel.get(ch) ?? ''], ch).toBe('remote')
  })

  it('a machine without the document service (a VPS) says it has no documents', async () => {
    const table = remoteHandlers(fakeCore())
    expect(REMOTE_POLICY.docsAvailable).toBe('remote')
    expect(await table[IPC.docsAvailable]()).toBe(false)
  })

  it('what only a machine without a screen takes over the bridge is in a table of its own', async () => {
    const setOn = vi.fn(async () => ({ state: 'off', bytes: 1 }))
    const table = headlessHandlers(fakeCore({ dictation: { setOn } as never }))
    const keys = Object.entries(REMOTE_POLICY).filter(([, p]) => p === 'headless').map(([k]) => IPC[k as keyof typeof IPC])
    expect(Object.keys(table)).toEqual(keys)
    await table[IPC.dictationSetOn](true)
    // Only a clear "on" turns it on.
    await table[IPC.dictationSetOn]('true')
    expect(setOn.mock.calls).toEqual([[true], [false]])
  })

  it('inbox handler works against a fake core', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'remote-handlers-'))
    dirs.push(data)
    const item = { key: 'kanban:main:t1', kind: 'blocked' as const, title: 'Question', who: 'nim', board: 'main', taskId: 't1', at: 1 }
    new InboxStore(new StateFile(join(data, 'state.json'))).upsertExternal(item)
    const inbox = new InboxStore(new StateFile(join(data, 'state.json')))
    const table = remoteHandlers(fakeCore({ inbox }))
    expect(await table[IPC.inbox]()).toEqual([expect.objectContaining(item)])
    await expect(table[IPC.inboxAnswerAsk]('nope', 'x') as Promise<unknown>).rejects.toThrow('⟦inbox.itemGone⟧{}')
  })

  it('rows of conversations and artifacts are placed, and a job that got no project says so', async () => {
    const placeRows = vi.fn(async (rows: object[]) => rows.map((r) => ({ ...r, origin: null })))
    const made = vi.fn(() => false)
    const rows = [{ id: 's1', profile: 'neo', origin: 'unknown' }]
    const chat = { sessions: async () => rows, sessionsPage: async () => ({ sessions: rows, state: 'ready' }) }
    const admin = { recentArtifactsSource: async () => [{ session: { id: 's1', title: null, profile: 'neo' }, rows: [] }] }
    const cron = { cronCreate: async () => ({ id: 'j1', profile: 'neo' }) }
    const table = remoteHandlers(fakeCore({ chat: chat as never, cron: cron as never, projects: { placeRows, made } as never }), { admin: admin as never })
    expect(await table[IPC.sessions]({ q: 'a' })).toEqual([{ id: 's1', profile: 'neo', origin: null }])
    expect(placeRows).toHaveBeenLastCalledWith(rows, false)
    expect(await table[IPC.sessionsPage]({})).toEqual({ sessions: [{ id: 's1', profile: 'neo', origin: null }], state: 'ready' })
    expect(placeRows).toHaveBeenLastCalledWith(rows, true)
    expect(await table[IPC.adminRecentArtifactsSource](10, 'neo')).toEqual([{ session: { id: 's1', title: null, profile: 'neo', origin: null }, rows: [] }])
    expect(await table[IPC.cronCreate]({}, 'neo', 'p_1')).toEqual({ id: 'j1', profile: 'neo', notLinked: true })
    made.mockReturnValue(true)
    expect(await table[IPC.cronCreate]({}, 'neo', 'p_1')).toEqual({ id: 'j1', profile: 'neo' })
  })

  it('project channels pass on checked arguments only', async () => {
    const projects = { create: vi.fn(), update: vi.fn(), items: vi.fn(), link: vi.fn(), remove: vi.fn(), setEnabled: vi.fn(), state: vi.fn(), createTask: vi.fn(), leaveOut: vi.fn() }
    const table = remoteHandlers(fakeCore({ projects: projects as never }))
    const call = async (ch: string, ...a: unknown[]) => table[ch](...a)
    await call(IPC.projectCreate, { name: 'A', board: null, createdBy: 'neo', archived: true, id: 'x' })
    expect(projects.create).toHaveBeenCalledWith({ name: 'A', board: null })
    await call(IPC.projectUpdate, 'p_1', { archived: true, slug: 'x' })
    expect(projects.update).toHaveBeenCalledWith('p_1', { archived: true })
    await call(IPC.projectItems, null)
    expect(projects.items).toHaveBeenCalledWith(null)
    await call(IPC.projectTaskCreate, 'p_1', { title: 'T', body: 5, assignee: 'neo', status: 'done' })
    expect(projects.createTask).toHaveBeenCalledWith('p_1', { title: 'T', assignee: 'neo' })
    await call(IPC.projectLeaveOut, { kind: 'doc', key: 'a.md', title: 'A' })
    expect(projects.leaveOut).toHaveBeenCalledWith({ kind: 'doc', key: 'a.md' })
    const refused: [string, unknown[]][] = [
      [IPC.projectLeaveOut, []],
      [IPC.projectLeaveOut, [{ kind: 'doc', key: 5 }]],
      [IPC.projectTaskCreate, ['', { title: 'T' }]],
      [IPC.projectCreate, [{ name: 5 }]],
      [IPC.projectCreate, [{ name: 'A', board: 5 }]],
      [IPC.projectCreate, [{ name: 'A', folder: null }]],
      [IPC.projectUpdate, ['', {}]],
      [IPC.projectUpdate, ['p_1', { archived: 'yes' }]],
      // Forgetting the id is not "no project".
      [IPC.projectItems, []],
      [IPC.projectLink, [{ kind: 'app', key: 'x' }]],
      [IPC.projectRemove, []],
      [IPC.projectsSetEnabled, ['false']]
    ]
    for (const f of Object.values(projects)) f.mockClear()
    for (const [ch, args] of refused) await expect(call(ch, ...args), ch).rejects.toThrow()
    for (const f of Object.values(projects)) expect(f).not.toHaveBeenCalled()
  })

  it('a proposal is decided only by a clear answer, with checked values', async () => {
    const proposals = { decide: vi.fn() }
    const table = remoteHandlers(fakeCore({ proposals: proposals as never }))
    const decide = async (...a: unknown[]) => table[IPC.projectDecide](...a)
    await decide('pp_1', { create: true, input: { name: 'A', archived: true, createdBy: 'x' } })
    await decide('pp_1', { create: true })
    await decide('pp_1', { create: false, input: { name: 'A' } })
    expect(proposals.decide.mock.calls).toEqual([['pp_1', { create: true, input: { name: 'A' } }], ['pp_1', { create: true, input: {} }], ['pp_1', { create: false }]])
    proposals.decide.mockClear()
    await decide('pp_1', { create: true, seen: { offers: { kind: 'folder', files: 3, x: 1 }, big: { kind: 'folder', files: 500, more: true, hidden: true }, u: { kind: 'folder', unread: true }, a: { kind: 'file' }, b: { kind: 'all' }, c: 5, d: { kind: 'folder', files: 'many' } } })
    expect(proposals.decide.mock.calls).toEqual([['pp_1', { create: true, input: {}, seen: { offers: { kind: 'folder', files: 3 }, big: { kind: 'folder', files: 500, more: true, hidden: true }, u: { kind: 'folder', unread: true }, a: { kind: 'file' }, d: { kind: 'folder' } } }]])
    proposals.decide.mockClear()
    for (const a of [[], ['pp_1'], ['pp_1', true], ['pp_1', {}], ['pp_1', { create: 'true' }], ['pp_1', { create: 1 }], ['', { create: true }], ['pp_1', { create: true, input: { name: 5 } }]]) await expect(decide(...a)).rejects.toThrow()
    expect(proposals.decide).not.toHaveBeenCalled()
  })

  it('a job is moved to a machine by its name only', async () => {
    const cron = { cronMove: vi.fn(async () => undefined) }
    const table = remoteHandlers(fakeCore({ cron } as never))
    await table[IPC.cronMove]('j1', 'vps', 'neo')
    expect(cron.cronMove.mock.calls).toEqual([['j1', 'vps', 'neo']])
    for (const to of ['pc', '', undefined, { mac: 1 }]) await expect(table[IPC.cronMove]('j1', to, 'neo') as Promise<unknown>).rejects.toThrow()
    expect(cron.cronMove).toHaveBeenCalledTimes(1)
  })

  it('what is made in a project is linked, and what is deleted is not any more', async () => {
    const projects = { made: vi.fn(), itemDeleted: vi.fn(), sessionsDeleted: vi.fn() }
    const chat = { create: vi.fn(async () => ({ storedId: 's1' })), deleteSession: vi.fn(async () => ['s2', 's1']) }
    const cron = { cronCreate: vi.fn(async () => ({ id: 'j1', profile: 'neo' })), cronDelete: vi.fn(async () => undefined) }
    const table = remoteHandlers(fakeCore({ projects, chat, cron } as never))
    await table[IPC.chatCreate]('neo', undefined, undefined, undefined, 'p_1')
    expect(chat.create).toHaveBeenLastCalledWith('neo', undefined, undefined, undefined, 'desktop', { projectId: 'p_1' })
    await table[IPC.chatCreate]('neo', 'T')
    expect(chat.create).toHaveBeenLastCalledWith('neo', 'T', undefined, undefined)

    const job = { kind: 'job', key: 'neo/j1' }
    expect(await table[IPC.cronCreate]({ schedule: '1h' }, 'neo', 'p_1')).toMatchObject({ id: 'j1' })
    expect(projects.made.mock.calls).toEqual([[job, 'p_1']])
    cron.cronCreate.mockRejectedValueOnce(new Error('down'))
    await expect(table[IPC.cronCreate]({ schedule: '1h' }, 'neo', 'p_1') as Promise<unknown>).rejects.toThrow('down')
    await table[IPC.cronCreate]({ schedule: '1h' }, 'neo')
    expect(projects.made).toHaveBeenCalledTimes(1)

    await table[IPC.cronDelete]('j1', 'neo')
    expect(projects.itemDeleted.mock.calls).toEqual([[job]])
    expect(await table[IPC.sessionDelete]('s2', 'neo')).toBeUndefined()
    expect(projects.sessionsDeleted.mock.calls).toEqual([['neo', ['s2', 's1']]])
    cron.cronDelete.mockRejectedValueOnce(new Error('down'))
    chat.deleteSession.mockRejectedValueOnce(new Error('down'))
    await expect(table[IPC.cronDelete]('j1', 'neo') as Promise<unknown>).rejects.toThrow('down')
    await expect(table[IPC.sessionDelete]('s2', 'neo') as Promise<unknown>).rejects.toThrow('down')
    expect(projects.itemDeleted).toHaveBeenCalledTimes(1)
    expect(projects.sessionsDeleted).toHaveBeenCalledTimes(1)
  })

  it("no channel writes into a guest's conversation, whatever else the caller sends", async () => {
    const SHARE = 'share-0123456789abcdef'
    const http = {
      get: async (path: string) => (path.startsWith('/api/cron') ? { id: 'j1', profile: SHARE } : path.endsWith('/messages') ? { messages: [] } : { id: 'g1', source: 'gui' }),
      send: vi.fn(async () => ({}))
    }
    const chat = new ChatService(http as never, { items: () => [], upsertExternal: vi.fn(() => true), resolve: vi.fn() })
    const sock = Object.assign(new EventEmitter(), {
      call: vi.fn(async () => ({ session_id: 'rt1' })),
      reply: vi.fn(),
      replyError: vi.fn(),
      whenReady: async () => undefined
    })
    chat.attach(sock, () => undefined)
    const table = remoteHandlers(fakeCore({ chat, cron: createCronAdmin(http as never) }))
    await table[IPC.chatOpen]('g1', SHARE)
    sock.call.mockClear()
    const refused: [string, unknown[]][] = [
      [IPC.chatSubmit, ['g1', 'x', [], { guest: SHARE }]],
      [IPC.chatSubmit, ['g1', 'x', ['/a'], { guest: SHARE }]],
      [IPC.chatSteer, ['g1', 'x', { guest: SHARE }]],
      [IPC.chatSlash, ['g1', '/yolo', { guest: SHARE }]],
      [IPC.sessionUpdate, ['g1', SHARE, { title: 'x' }]],
      [IPC.sessionDelete, ['g1', 'default']],
      [IPC.cronTrigger, ['j1', 'default']],
      [IPC.cronDelete, ['j1', 'default']]
    ]
    for (const [channel, args] of refused) await expect((async () => table[channel](...args))(), channel).rejects.toThrow()
    expect(sock.call).not.toHaveBeenCalled()
    expect(http.send).not.toHaveBeenCalled()
    sock.emit('request', { id: 'srq-1', method: 'approval', params: { session_id: 'rt1', command: 'rm -rf x', pattern_key: 'recursive delete', pattern_keys: ['recursive delete'], choices: ['once', 'session', 'always', 'deny'] } })
    await expect(table[IPC.chatRespond]('srq-1', { choice: 'session' }) as Promise<unknown>).rejects.toThrow(/sharing\.onceOnly/)
    await table[IPC.chatRespond]('srq-1', { choice: 'once' })
    expect(sock.reply).toHaveBeenCalledWith('srq-1', { choice: 'once' })
  })
})
