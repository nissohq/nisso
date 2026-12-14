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
import { MAC_ONLY_REMOTE, remoteHandlers } from './remote-handlers'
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
