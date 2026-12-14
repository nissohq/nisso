// @vitest-environment node
// End-to-end over the mock engine (scripts/mock-engine): real ChatSocket + ChatService.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
// @ts-expect-error untyped .mjs dev script
import { startMock } from '../../../scripts/mock-engine/server.mjs'
import type { ChatEvent } from '../../shared/chat'
import type { InboxItem } from '../../shared/inbox'
import type { EngineHttp } from '../engine-api/http'
import { ChatService } from './service'
import { ChatSocket } from './socket'

let mock: { url: string; close(): void; lastAttachments(stored: string): string[] }
beforeAll(async () => {
  mock = await startMock({ port: 0, chatStepMs: 1 })
})
afterAll(() => mock.close())

function mkHttp(base: string) {
  const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json' }
  return {
    get: async (path: string, q: Record<string, string | number | boolean | undefined> = {}) => {
      const u = new URL(path, base)
      for (const [k, v] of Object.entries(q)) if (v !== undefined) u.searchParams.set(k, String(v))
      const r = await fetch(u, { headers })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    },
    wsAuth(this: { wsTicket(): Promise<string> }) {
      return this.wsTicket().then((ticket) => ({ ticket }))
    },
    wsTicket: async () => ((await (await fetch(`${base}/api/auth/ws-ticket`, { method: 'POST', headers })).json()) as { ticket: string }).ticket
  }
}

describe('ChatService over the mock', () => {
  it('opens, streams, creates, and raises a background approval in the inbox', async () => {
    const http = mkHttp(mock.url)
    const items: InboxItem[] = []
    const store = {
      items: () => items,
      upsertExternal: (i: InboxItem) => (items.push(i), true),
      resolve: (k: string) => {
        const i = items.findIndex((x) => x.key === k)
        if (i >= 0) items.splice(i, 1)
      }
    }
    // not attentive: the approval notifies once whether it arrives before or after close() (no timing dependence)
    const svc = new ChatService(http as never, store, { mediaNote: false, isRendererAttentive: () => false })
    const sock = new ChatSocket(mock.url, http as unknown as EngineHttp, { pingMs: 60_000 })
    const notify = vi.fn()
    svc.attach(sock, notify)
    const events: ChatEvent[] = []
    svc.on('event', (e: ChatEvent) => events.push(e))
    await sock.start()
    try {
      const id = '20261124_090112_a1b2c3'
      const o = await svc.open(id, 'default')
      expect(o.rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6])
      expect(o.readOnly).toBe(false)
      await svc.submit(id, 'Hello', ['/Users/mock/.hermes/uploads/web-1-a.txt'])
      expect(mock.lastAttachments(id)).toEqual(['/Users/mock/.hermes/uploads/web-1-a.txt'])
      await vi.waitFor(() => expect(events.some((e) => e.storedId === id && e.type === 'message.complete')).toBe(true), { timeout: 10_000 })
      expect(events.every((e) => e.storedId === id)).toBe(true)

      const auto = await svc.open('20261124_070000_k1k2k3', 'nim')
      expect(auto.readOnly).toBe('automatic')

      const n = await svc.create('default')
      await svc.submit(n.storedId, 'Please, approval is needed')
      svc.close(n.storedId) // running: the approval becomes an inbox item
      await vi.waitFor(() => expect(items).toHaveLength(1), { timeout: 10_000 })
      expect(items[0]).toMatchObject({ kind: 'chat-approval', who: 'default', sessionId: n.storedId })
      expect(notify).toHaveBeenCalledTimes(1)
      const reqId = items[0].key.split(':').at(-1)!
      svc.respond(reqId, { choice: 'deny' })
      expect(items).toEqual([])
      await vi.waitFor(() => expect(events.some((e) => e.storedId === n.storedId && e.type === 'message.complete')).toBe(true), { timeout: 10_000 })

      const list = await svc.sessions({ profile: 'default' })
      expect(list.some((s) => s.id === n.storedId)).toBe(true)
      expect(list.every((s) => s.source !== 'cron')).toBe(true)
      expect((await svc.sessions({ profile: 'nim', automatic: true })).map((s) => s.source).sort()).toEqual(['cron', 'kanban', 'kanban', 'kanban', 'subagent'])
      expect((await svc.sessions({ profile: 'nim' })).map((s) => s.source)).toEqual(['gui', 'gui'])
      expect((await svc.sessions({ profile: 'mira' })).length).toBe(2)
    } finally {
      sock.stop()
      svc.detach()
    }
  }, 30_000)
})
