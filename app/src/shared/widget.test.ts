import { describe, expect, it } from 'vitest'
import { badgeCount, groupInbox, type InboxItem, type InboxKind } from './inbox'
import { BRIDGE_API, itemUrl, widgetList } from './widget'

const NOW = 1_790_000_000
const item = (kind: InboxKind, key: string, extra: Partial<InboxItem> = {}): InboxItem => ({ key, kind, title: key, who: 'kira', at: NOW - 60, ...extra })
const name = (id: string): string => ({ kira: 'Kira' })[id] ?? id
const list = (items: InboxItem[], max?: number) => widgetList(items, NOW, name, max)

describe('widgetList', () => {
  it('count is all of them, items at most seven', () => {
    const items = Array.from({ length: 9 }, (_, i) => item('approval', `k${i}`))
    expect(list(items)).toMatchObject({ v: 1, at: NOW, count: 9 })
    expect(list(items).items).toHaveLength(7)
    expect(list(items, 2)).toMatchObject({ count: 9, items: [{ key: 'k0' }, { key: 'k1' }] })
    expect(list([])).toEqual({ v: 1, at: NOW, count: 0, items: [] })
  })

  it('snoozed, closed and info items are not in it', () => {
    const items = [
      item('approval', 'open'),
      item('approval', 'later', { snoozedUntil: NOW + 1 }),
      item('approval', 'quiet', { snoozedUntil: 'activity' }),
      item('approval', 'back', { snoozedUntil: NOW }),
      item('blocked', 'closed', { closed: { at: NOW - 5, reason: 'answered' } }),
      item('done', 'done'),
      item('skill', 'skill'),
      item('ask', 'message', { ask: { askId: 'm', question: 'x', expectsAnswer: false, profile: 'kira' } })
    ]
    const l = list(items)
    expect(l.items.map((i) => i.key)).toEqual(['open', 'back'])
    expect(l.count).toBe(2)
    expect(l.count).toBe(badgeCount(items, NOW))
  })

  it('the same order as Needs you', () => {
    const items = [item('failed', 'f'), item('approval', 'new', { at: NOW - 1 }), item('approval', 'old', { firstAt: NOW - 900 }), item('engine', 'e'), item('takeover', 't')]
    const keys = list(items).items.map((i) => i.key)
    expect(keys).toEqual(['e', 't', 'old', 'new', 'f'])
    expect(keys).toEqual(groupInbox(items, NOW).todo.map((i) => i.key))
  })

  it('an item has these fields and no others; its time is in unix seconds, as it came', () => {
    const full = item('approval', 'kanban:a:1', { title: 'Approve the invoice', summary: 'PRIVATE', board: 'a', taskId: '1', firstAt: NOW - 900 })
    expect(list([full]).items).toEqual([{ key: 'kanban:a:1', title: 'Approve the invoice', who: 'Kira', kind: 'approval', at: NOW - 60, url: '/#/inbox/kanban%3Aa%3A1' }])
  })

  it('a title is cut at 120, between whole characters', () => {
    const title = (s: string) => list([item('approval', 'k', { title: s })]).items[0].title
    expect(title('a'.repeat(120))).toBe('a'.repeat(120))
    expect(title('a'.repeat(121))).toBe(`${'a'.repeat(119)}…`)
    expect(title(`${'a'.repeat(118)}\u{1f600}aaa`)).toBe(`${'a'.repeat(118)}…`)
  })

  it('an item without a title has the words of its kind, in the given language', () => {
    const title = (i: InboxItem, t?: (k: string) => string) => widgetList([i], NOW, name, undefined, t).items[0].title
    expect(title(item('approval', 'k', { title: '' }))).toBe('Waiting for your approval')
    expect(title(item('blocked', 'k', { title: ' \n' }))).toBe('Asks you')
    expect(title(item('failed', 'k', { title: undefined as unknown as string }))).toBe('Reported a failure')
    expect(title(item('failed', 'k', { title: '' }), (k) => `t:${k}`)).toBe('t:inbox.reason.failed')
  })

  it('half a character anywhere leaves the list readable for the phone', () => {
    const bad = 'x\ud83d'
    const l = list([item('chat-approval', bad, { title: bad, who: bad, sessionId: bad }), item('approval', `2${bad}`)])
    expect(l.count).toBe(2)
    // JSON spells a half one as \ud83d, which Swift refuses.
    expect(JSON.stringify(l)).not.toMatch(/\\ud83d/)
    expect(l.items[0].url).toBe('/#/chat/x%EF%BF%BD/x%EF%BF%BD')
  })

  it('who it is from: a guest with the bot, a scheduled job; app-made titles in the given language', () => {
    const t = (k: string, o?: { name?: string }) => `${k}${o?.name ?? ''}`
    const items = [
      item('chat-approval', 'g', { who: 'share-1', guest: { name: 'Anna', bot: 'Kira' } }),
      item('project', 'p', { titleKey: 'inbox.projectProposal', titleParams: { name: '!' } }),
      item('failed', 'c', { who: 'cron', jobId: 'j' })
    ]
    const l = widgetList(items, NOW, name, undefined, t)
    expect(l.items.map((i) => [i.who, i.title])).toEqual([['Anna · Kira', 'g'], ['Kira', 'inbox.projectProposal!'], ['inbox.sender.cron', 'c']])
  })
})

it('itemUrl: a chat approval opens its chat, all else its details', () => {
  expect(itemUrl(item('chat-approval', 'chat:s:r', { sessionId: 's/1' }))).toBe('/#/chat/kira/s%2F1')
  expect(itemUrl(item('chat-approval', 'chat:s:r'))).toBe('/#/inbox/chat%3As%3Ar')
  expect(itemUrl({ key: 'a/b' })).toBe('/#/inbox/a%2Fb')
})

it('the API number', () => {
  expect(BRIDGE_API).toBe(2)
})
