import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import { isTodo, priorityOf } from '../../shared/inbox'
import { outcomeText, TakeoverService, type TakeoverDeps } from './takeover'
import { IDENTITY } from '../../shared/identity'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000_000)
})
afterEach(() => vi.useRealTimers())

function setup(stored: unknown = { v: 1, requests: [] }) {
  let saved: any = stored
  const items = new Map<string, InboxItem>()
  const closed: [string, string][] = []
  const delivered: [string, string][] = []
  const taken: string[] = []
  const notified: InboxItem[] = []
  let n = 0
  const deps: TakeoverDeps = {
    file: { read: () => saved, write: (v: unknown) => (saved = JSON.parse(JSON.stringify(v))) } as any,
    inbox: {
      upsertExternal: (i: InboxItem) => {
        const isNew = !items.has(i.key)
        items.set(i.key, i)
        return isNew
      },
      close: (k: string, r: any) => void closed.push([k, r]),
      resolve: (k: string) => void items.delete(k),
      items: () => [...items.values()]
    } as any,
    pickSession: async (p) => (p === 'sage' ? 'sess-1' : undefined),
    deliver: vi.fn(async (req, outcome) => {
      delivered.push([req.id, outcome])
      return 'steer' as const
    }),
    notify: (i) => void notified.push(...i),
    newId: () => `tk_${++n}`
  }
  const svc = new TakeoverService(deps)
  return { svc, deps, items, closed, delivered, taken, notified, saved: () => saved }
}

describe('TakeoverService', () => {
  it('request: a pending inbox item in the right conversation, a notification, 30 min deadline', async () => {
    const t = setup()
    const r = await t.svc.request('sage', { instruction: 'Sign in to the Meta Business account.', kind: 'sign_in', site: 'business.facebook.com' })
    expect(r).toMatchObject({ id: 'tk_1', profile: 'sage', sessionId: 'sess-1', status: 'pending', expiresAt: 10_000_000 + 1_800_000 })
    const item = t.items.get('takeover:sage:tk_1')!
    expect(item).toMatchObject({ kind: 'takeover', title: 'Take over: sign-in needed', who: 'sage', sessionId: 'sess-1' })
    expect(isTodo(item)).toBe(true)
    expect(priorityOf(item)).toBe(2)
    expect(t.notified).toHaveLength(1)
    expect(t.svc.pending('sage')?.id).toBe('tk_1')
    expect(t.svc.status('sage').status).toBe('pending')
    expect(t.svc.status('sage', 'tk_1').expires_at).toBe(new Date(10_000_000 + 1_800_000).toISOString())
  })

  it('done / skipped / vault close the item and tell the bot once', async () => {
    for (const answer of ['done', 'skipped', 'vault'] as const) {
      const t = setup()
      const r = await t.svc.request('sage', { instruction: 'x', kind: 'captcha' })
      await t.svc.answer(r.id, answer)
      expect(t.closed).toEqual([[`takeover:sage:${r.id}`, 'answered']])
      expect(t.delivered).toEqual([[r.id, answer]])
      expect(t.svc.status('sage', r.id).status).toBe(answer)
      expect(t.svc.pending('sage')).toBeUndefined()
      await expect(t.svc.answer(r.id, 'done')).rejects.toThrow('browser.requestNotPending')
      expect(t.delivered).toHaveLength(1)
    }
  })

  it('expires after 30 minutes and tells the bot', async () => {
    const t = setup()
    const r = await t.svc.request('mira', { instruction: 'x', kind: 'payment' })
    expect(r.sessionId).toBeUndefined()
    vi.advanceTimersByTime(1_799_999)
    expect(t.svc.status('mira').status).toBe('pending')
    vi.advanceTimersByTime(1)
    await Promise.resolve()
    expect(t.svc.status('mira').status).toBe('expired')
    expect(t.closed).toEqual([[`takeover:mira:${r.id}`, 'expired']])
    expect(t.delivered).toEqual([[r.id, 'expired']])
  })

  it('a new request replaces the profile’s pending one without a second delivery', async () => {
    const t = setup()
    const a = await t.svc.request('sage', { instruction: 'a', kind: 'other' })
    const b = await t.svc.request('sage', { instruction: 'b', kind: 'other' })
    expect(t.svc.status('sage', a.id).status).toBe('expired')
    expect(t.svc.pending('sage')?.id).toBe(b.id)
    expect(t.delivered).toEqual([])
  })

  it('a stored pending request survives a restart; one past its deadline expires on load', async () => {
    const t = setup()
    await t.svc.request('sage', { instruction: 'x', kind: 'sign_in' })
    const stored = t.saved()
    const again = setup(stored)
    expect(again.svc.pending('sage')).toBeTruthy()
    vi.setSystemTime(10_000_000 + 1_800_001)
    const late = setup(stored)
    await Promise.resolve()
    expect(late.svc.pending('sage')).toBeUndefined()
    expect(late.delivered[0][1]).toBe('expired')
  })

  it('status of another profile’s request is not visible', async () => {
    const t = setup()
    const r = await t.svc.request('sage', { instruction: 'x', kind: 'sign_in' })
    expect(() => t.svc.status('mira', r.id)).toThrow('No such takeover request')
    expect(() => t.svc.status('mira')).toThrow('You have no takeover request')
  })

  it('outcome texts are marked and instructive', () => {
    const req = { id: 'x', profile: 'p', kind: 'sign_in', instruction: '', createdAt: 0, expiresAt: 0, status: 'pending', site: 'business.facebook.com' } as const
    expect(outcomeText(req, 'done')).toBe(`[${IDENTITY.productName}] Anna handed the browser back (done). Re-read the page before you continue.\n\nRespond to Anna in English.`)
    expect(outcomeText(req, 'vault')).toContain('browser_vault fill')
    expect(outcomeText(req, 'vault')).toContain('business.facebook.com')
    expect(outcomeText(req, 'skipped')).toMatch(new RegExp(`^\\[${IDENTITY.productName}\\]`))
  })

  it('forget (bot deleted): the pending request ends without a delivery and leaves inbox', async () => {
    const t = setup()
    await t.svc.request('sage', { instruction: 'x', kind: 'sign_in' })
    await t.svc.request('vesper', { instruction: 'y', kind: 'captcha' })
    t.svc.forget('sage')
    await Promise.resolve()
    expect(t.svc.pending('sage')).toBeUndefined()
    expect(t.svc.pending('vesper')).toBeDefined()
    expect(t.closed).toContainEqual(['takeover:sage:tk_1', 'expired'])
    expect(t.delivered).toEqual([])
  })
})
