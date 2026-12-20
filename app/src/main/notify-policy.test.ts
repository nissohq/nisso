// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { actionsForItem, type InboxItem, type InboxKind } from '../shared/inbox'
import { badgeCount, notificationFor, reminderNotification, snoozeEndNotification, planNotifications, trayEntries, morningNotification } from './notify-policy'
import { InboxStore } from './inbox/store'
import { payloadFor } from './mobile/push'
import { StateFile } from './state-file'

const NOW = 1_000_000
const it_ = (kind: InboxKind, at = NOW, key = `k-${kind}-${at}`): InboxItem => ({
  key, kind, title: 'Write the article', who: 'vesper', at
})

describe('notificationFor', () => {
  it('chat-approval: Waiting for approval, body <profile> · <session title>', () => {
    const item: InboxItem = { key: 'chat:s1:srq-1', kind: 'chat-approval', title: 'Chat', who: 'nim', at: NOW, sessionId: 's1' }
    expect(notificationFor(item)).toEqual({ title: 'Waiting for approval', body: 'nim · Chat' })
    expect(actionsForItem(item)).toEqual(['answer', 'snooze', 'close'])
  })

  it('maps each kind to Hungarian title and who · title body', () => {
    const titles: Record<Exclude<InboxKind, 'skill' | 'app' | 'notice'>, string> = {
      approval: 'Waiting for approval',
      blocked: 'Stuck',
      failed: 'Failed',
      done: 'Done',
      cron: 'Scheduled job ran',
      'chat-approval': 'Waiting for approval',
      stuck: 'Stuck task',
      ask: 'A question is waiting for you',
      takeover: 'Take over the browser',
      engine: 'The engine stopped',
      homebase: 'Home: a decision is needed',
      'guest-join': 'A guest wants to join',
      project: 'A bot proposes a project',
      cronMissed: 'A scheduled run was missed'
    }
    for (const [kind, title] of Object.entries(titles) as [InboxKind, string][]) {
      expect(notificationFor(it_(kind))).toEqual({ title, body: 'vesper · Write the article' })
    }
  })

  it('a published app never notifies (info item)', () => {
    expect(notificationFor({ key: 'app:a:v1', kind: 'app', title: 'A', who: 'seo', at: NOW, app: { slug: 'a', title: 'A', version: 1 } })).toBeNull()
  })

  it('a learned skill never notifies', () => {
    expect(notificationFor(it_('skill'))).toBeNull()
  })

  it('a notice of the app never notifies (it waits in the inbox)', () => {
    expect(notificationFor(it_('notice'))).toBeNull()
  })

  it('ask question and ask message have their own titles', () => {
    const q = { key: 'ask:p:t', kind: 'ask', title: 'Blue or red?', who: 'nim', at: 1, ask: { askId: 'a', question: 'Q', expectsAnswer: true, profile: 'nim' } } as InboxItem
    const m = { ...q, key: 'ask-msg:p:m', ask: { ...q.ask!, expectsAnswer: false } }
    expect(notificationFor(q)?.title).toBe('A question is waiting for you')
    expect(notificationFor(m)).toEqual({ title: 'Message from a bot', body: 'nim · Blue or red?' })
  })

  it("a guest's request names the guest and the bot, not the share's profile", () => {
    expect(notificationFor({ ...it_('chat-approval'), who: 'share-0123456789abcdef', guest: { name: 'Anna', bot: 'Kira' } })?.body).toBe('Anna · Kira · Write the article')
  })

  it('returns null for an unknown kind', () => {
    expect(notificationFor({ ...it_('done'), kind: 'weird' as InboxKind })).toBeNull()
  })
})

describe('planNotifications', () => {
  it('one notification per item (with its key) for up to 3 items', () => {
    const items = [it_('approval', NOW, 'a'), it_('done', NOW, 'b'), it_('cron', NOW, 'c')]
    expect(planNotifications(items)).toEqual([
      { title: 'Waiting for approval', body: 'vesper · Write the article', key: 'a' },
      { title: 'Done', body: 'vesper · Write the article', key: 'b' },
      { title: 'Scheduled job ran', body: 'vesper · Write the article', key: 'c' }
    ])
    expect(planNotifications([])).toEqual([])
  })

  it('more than 3 items in one batch collapse into a single summary without a key', () => {
    const items = [1, 2, 3, 4].map((n) => it_('approval', NOW, `k${n}`))
    expect(planNotifications(items)).toEqual([{ title: 'Needs you', body: '4 new items waiting for you', key: null }])
  })
})

describe('badgeCount', () => {
  it('counts only items that need the user (done/cron are informational)', () => {
    const day = 24 * 3600
    const items = [
      it_('approval', NOW - 10 * day),
      it_('blocked', NOW - 3 * day),
      { ...it_('failed', NOW - 2 * day), taskId: 't9' },
      it_('done', NOW - 60),
      it_('cron', NOW - day + 5),
      it_('done', NOW - day - 5),
      it_('cron', NOW - 3 * day)
    ]
    expect(badgeCount(items, NOW)).toBe(3)
    expect(badgeCount([], NOW)).toBe(0)
  })

  it('defaults now to the wall clock', () => {
    expect(badgeCount([it_('done', Math.floor(Date.now() / 1000)), it_('approval', 0)])).toBe(1)
  })
})

describe('trayEntries', () => {
  it('returns the badge count and the first 5 counted items, longest waiting first', () => {
    const items = Array.from({ length: 7 }, (_, i) => it_('approval', NOW - i, `a${i}`))
    items.push(it_('done', NOW - 3 * 24 * 3600, 'old-done'))
    const r = trayEntries([...items].reverse(), NOW)
    expect(r.count).toBe(7)
    expect(r.top.map((i) => i.key)).toEqual(['a6', 'a5', 'a4', 'a3', 'a2'])
  })

  it('trayEntries follows priority', () => {
    const items = [
      { ...it_('blocked', NOW - 100, 'q') },
      { ...it_('blocked', NOW - 50, 's'), signal: { type: '2fa' as const, origin: 'x' } },
      it_('approval', NOW - 500, 'r')
    ]
    // signal block (1) > plain question (3) > review (4), despite the review waiting longest
    expect(trayEntries(items, NOW).top.map((i) => i.key)).toEqual(['s', 'q', 'r'])
  })
})

describe('seeded items never notify', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

  it('an event re-announcing a seeded review task is not returned as new', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'))
    dirs.push(d)
    const store = new InboxStore(new StateFile(path.join(d, 'state.json')), () => NOW)
    store.seedOpen('main', [{ id: 't7', title: 'Old', assignee: 'vesper', status: 'review' }])
    expect(store.items()).toHaveLength(1)
    const lookup = async () => ({ title: 'Old', assignee: 'vesper' as string | null })
    const added = await store.apply('main', [
      { id: 5, task_id: 't7', run_id: null, kind: 'review_requested', payload: null, created_at: NOW, board: 'main' }
    ], 5, lookup)
    expect(added).toEqual([])
  })
})

describe('timer notifications', () => {
  it('reminder and snooze end texts', () => {
    const i = it_('blocked', NOW, 'k')
    expect(reminderNotification(i)).toEqual({ title: 'Still waiting for your answer', body: 'Write the article', key: 'k' })
    expect(snoozeEndNotification(i)).toEqual({ title: 'Stuck', body: 'Write the article', key: 'k' })
  })
})

describe('morningNotification', () => {
  it('says 3 wait for you, 1 routine failed (failing comes from the shared cron helper)', () => {
    const items: InboxItem[] = [it_('approval', NOW, 'a'), it_('approval', NOW, 'b'), { ...it_('failed', NOW, 'f2'), taskId: 't1', escalated: true }]
    const n = morningNotification(items, NOW, 1)!
    expect(n.title).toBe("Today's summary")
    expect(n.key).toBeNull()
    expect(n.body).toBe('3 waiting for you, 1 routines failing')
  })

  it('a failing routine alone is worth a notification', () => {
    expect(morningNotification([], NOW, 2)!.body).toBe('2 routines failing')
  })

  it('nothing to say gives null', () => {
    expect(morningNotification([it_('done')], NOW)).toBeNull()
  })

  it('does not count snoozed to-dos', () => {
    expect(morningNotification([{ ...it_('approval'), snoozedUntil: NOW + 3600 }], NOW)).toBeNull()
  })
})

describe('a bot proposes a project', () => {
  const proposal: InboxItem = { key: 'project:pp_1', kind: 'project', title: 'New project: Wholesale', titleKey: 'inbox.projectProposal', titleParams: { name: 'Wholesale' }, who: 'neo', proposal: 'pp_1', at: NOW }

  it('notifies with the name of the project, and the phone opens that item in the inbox', () => {
    const [plan] = planNotifications([proposal])
    expect(plan).toEqual({ title: 'A bot proposes a project', body: 'neo · New project: Wholesale', key: 'project:pp_1' })
    expect(payloadFor(plan, [proposal], 1).url).toBe('/#/inbox/project%3App_1')
  })

  it('decided before the notification went: it still opens that item, which shows how it was decided', () => {
    const [plan] = planNotifications([proposal])
    expect(payloadFor(plan, [], 0).url).toBe('/#/inbox/project%3App_1')
  })
})
