// @vitest-environment node
import { describe, test, expect } from 'vitest'
import {
  discussionSubject,
  STRANDED_KEY,
  actionsForItem,
  badgeCount,
  canDiscuss,
  canCloseWithoutAnswer,
  filterInbox,
  groupInbox,
  isHumanCreator,
  isQuestion,
  isTodo,
  priorityOf,
  snoozeOptions,
  GUEST_JOIN_TITLE,
  PROJECT_PROPOSAL_TITLE,
  type InboxItem,
  type InboxKind
} from './inbox'
import { previewOf, reasonOf, senderOf, subjectOf } from './inboxText'

const NOW = new Date(2026, 10, 26, 10, 0).getTime() / 1000
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi).getTime() / 1000
const it = (kind: InboxKind, key: string, atS: number, extra: Partial<InboxItem> = {}): InboxItem => ({ key, kind, title: key, who: 'alfa', at: atS, ...extra })
const ask = (expectsAnswer = true): InboxItem['ask'] => ({ askId: 'a1', question: 'Q?', expectsAnswer, profile: 'alfa' })
const signal = { type: 'vault-key', why: 'x', for: 'y' } as unknown as InboxItem['signal']

describe('priorityOf', () => {
  test('orders signal > chat > question > review > stuck error > stuck warning', () => {
    const items = [
      it('blocked', 'sig', 1, { taskId: 't', signal }),
      it('chat-approval', 'chat', 1),
      it('blocked', 'q', 1, { taskId: 't' }),
      it('ask', 'ask', 1, { ask: ask() }),
      it('approval', 'rev', 1, { taskId: 't' }),
      it('stuck', 'se', 1, { stuck: { kind: 'k', severity: 'error', detail: '', status: 'running', more: 0 } }),
      it('failed', 'fail', 1, { taskId: 't' }),
      it('stuck', 'sw', 1, { stuck: { kind: 'k', severity: 'warning', detail: '', status: 'running', more: 0 } })
    ]
    expect(items.map(priorityOf)).toEqual([1, 2, 3, 3, 4, 5, 5, 6])
  })

  test('is null for non-todos', () => {
    expect(priorityOf(it('done', 'd', 1))).toBeNull()
    expect(priorityOf(it('ask', 'm', 1, { ask: ask(false) }))).toBeNull()
  })
})

test('isQuestion: what can be talked over before it is decided', () => {
  const blocked = it('blocked', 'b', 1, { taskId: 't' })
  for (const i of [blocked, { ...blocked, blockKind: 'needs_input' }, { ...blocked, question: true as const }, it('ask', 'a', 1, { ask: ask() })]) {
    expect(isQuestion(i)).toBe(true)
    expect(isQuestion({ ...i, closed: { at: 2, reason: 'answered' } })).toBe(false)
  }
  for (const i of [{ ...blocked, signal }, { ...blocked, blockKind: 'capability' }, it('ask', 'm', 1, { ask: ask(false) }), it('approval', 'p', 1), it('stuck', 's', 1), it('chat-approval', 'c', 1)]) expect(isQuestion(i)).toBe(false)
})

describe('capability blocks', () => {
  const cap = it('blocked', 'cap', 1, { taskId: 't', blockKind: 'capability' })
  test('are priority 1; needs_input without signal is not', () => {
    expect(priorityOf(cap)).toBe(1)
    expect(priorityOf(it('blocked', 'ni', 1, { taskId: 't', blockKind: 'needs_input' }))).toBe(3)
  })
})

describe('groupInbox', () => {
  test('puts the oldest-waiting first within a tier', () => {
    const g = groupInbox([it('blocked', 'new', NOW, { firstAt: 100, taskId: 't' }), it('blocked', 'old', NOW, { firstAt: 50, taskId: 't' })], NOW)
    expect(g.todo.map((i) => i.key)).toEqual(['old', 'new'])
  })

  test('sorts by priority before waiting time', () => {
    const g = groupInbox([it('approval', 'rev', NOW, { firstAt: 1, taskId: 't' }), it('chat-approval', 'chat', NOW, { firstAt: 99 })], NOW)
    expect(g.todo.map((i) => i.key)).toEqual(['chat', 'rev'])
  })

  test('snoozed items leave todo and the badge', () => {
    const snoozed = it('blocked', 'b', NOW, { taskId: 't', snoozedUntil: NOW + 3600 })
    const g = groupInbox([snoozed], NOW)
    expect(g.snoozed).toEqual([snoozed])
    expect(g.todo).toEqual([])
    expect(badgeCount([snoozed], NOW)).toBe(0)
    const expired = { ...snoozed, snoozedUntil: NOW - 1 }
    expect(groupInbox([expired], NOW).todo).toEqual([expired])
    expect(groupInbox([{ ...snoozed, snoozedUntil: 'activity' as const }], NOW).snoozed).toHaveLength(1)
  })

  test('a closed item lands in doneToday, not todo', () => {
    const c = it('blocked', 'b', NOW - 100, { taskId: 't', closed: { at: NOW, reason: 'no-answer' } })
    const g = groupInbox([c], NOW)
    expect(g.doneToday).toEqual([c])
    expect(g.todo).toEqual([])
    expect(g.info).toEqual([])
    expect(groupInbox([{ ...c, closed: { at: at(2026, 10, 25, 23, 0), reason: 'expired' } }], NOW).doneToday).toEqual([])
  })

  test('every failed cron job is a to-do, escalated or not', () => {
    const plain = it('failed', 'f1', NOW - 5, { jobId: 'j' })
    const esc = it('failed', 'f2', NOW - 5, { jobId: 'j', escalated: true })
    expect(groupInbox([plain], NOW).todo).toEqual([plain])
    expect(groupInbox([plain], NOW).info).toEqual([])
    expect(badgeCount([plain, esc], NOW)).toBe(2)
    expect(groupInbox([esc], NOW).todo).toEqual([esc])
    expect(priorityOf(plain)).toBe(5)
  })

  test('info: done and cron from today, newest first; older drop out', () => {
    const g = groupInbox(
      [it('done', 'old', at(2026, 10, 25, 23, 59)), it('done', 'd1', NOW - 400), it('cron', 'c1', NOW - 10), it('approval', 'a', NOW, { taskId: 't' })],
      NOW
    )
    expect(g.info.map((i) => i.key)).toEqual(['c1', 'd1'])
    expect(g.todo.map((i) => i.key)).toEqual(['a'])
  })
})

describe('canDiscuss', () => {
  test('every to-do with someone to talk to', () => {
    expect(canDiscuss(it('stuck', 'stuck:main:t', 1, { taskId: 't', board: 'main' }))).toBe(true)
    expect(canDiscuss(it('failed', 'kanban:main:t', 1, { taskId: 't', board: 'main' }))).toBe(true)
    // a failed cron run: with the job's bot; the folded dispatcher item: with the engine
    expect(canDiscuss(it('failed', 'cron:j:r', 1, { jobId: 'j', runId: 'r', escalated: true }))).toBe(true)
    expect(canDiscuss(it('stuck', STRANDED_KEY, 1))).toBe(true)
    expect(canDiscuss(it('cron', 'c', 1))).toBe(false)
  })
  test('the folded dispatcher item starts a new discussion per episode', () => {
    expect(discussionSubject(it('stuck', STRANDED_KEY, 9, { firstAt: 5 }))).toBe('stranded:5')
    expect(discussionSubject(it('failed', 'cron:j:r', 1, { jobId: 'j', runId: 'r' }))).toBe('cron:j:r')
  })
})

/** inbox never shows a dead end: every to-do the producers make has a reply, a decision or a conversation. */
describe('every to-do can be acted on', () => {
  const todos: InboxItem[] = [
    it('approval', 'kanban:m:t', 1, { taskId: 't', board: 'm' }),
    it('blocked', 'kanban:m:t', 1, { taskId: 't', board: 'm' }),
    it('chat-approval', 'chat:s:r', 1, { sessionId: 's', requestId: 'r' }),
    it('ask', 'ask:a', 1, { ask: ask() }),
    it('stuck', 'stuck:m:t', 1, { taskId: 't', board: 'm' }),
    it('stuck', STRANDED_KEY, 1, { stuck: { kind: 'stranded_in_ready', severity: 'error', detail: '', status: 'ready', more: 0, tasks: [] } }),
    it('failed', 'kanban:m:t', 1, { taskId: 't', board: 'm' }),
    it('failed', 'cron:j:r', 1, { jobId: 'j', runId: 'r', escalated: true }),
    it('takeover', 'takeover:x', 1, { sessionId: 's' })
  ]
  test.each(todos.map((t) => [t.kind, t.key, t] as const))('%s %s', (_k, _key, item) => {
    expect(isTodo(item)).toBe(true)
    const acts = actionsForItem(item).filter((a) => a !== 'snooze')
    expect(acts.length > 0 || canDiscuss(item)).toBe(true)
  })
})

describe('closing rules', () => {
  test('review and stuck can never be closed without an answer', () => {
    for (const i of [it('approval', 'a', 1, { taskId: 't' }), it('stuck', 's', 1)]) expect(canCloseWithoutAnswer(i)).toBe(false)
    expect(canCloseWithoutAnswer(it('chat-approval', 'c', 1))).toBe(true)
    expect(canCloseWithoutAnswer(it('blocked', 'b', 1, { taskId: 't' }))).toBe(true)
    expect(canCloseWithoutAnswer(it('ask', 'k', 1, { ask: ask() }))).toBe(true)
    // legacy item without a kind
    expect(priorityOf(it('blocked', 'b', 1, { taskId: 't' }))).toBe(3)
  })
})

describe('actionsForItem', () => {
  test.each([
    [it('approval', 'a', 1, { taskId: 't' }), ['approve', 'changes', 'reject', 'snooze']],
    [it('blocked', 'b', 1, { taskId: 't' }), ['answer', 'reject', 'snooze', 'close']],
    [it('chat-approval', 'c', 1), ['answer', 'snooze', 'close']],
    [it('ask', 'k', 1, { ask: ask() }), ['answer', 'snooze', 'close']],
    [it('ask', 'm', 1, { ask: ask(false) }), ['read']],
    [it('stuck', 's', 1, { taskId: 't' }), ['restart', 'changes', 'release', 'snooze']],
    [it('stuck', 'stuck:system:stranded', 1), ['snooze']],
    [it('failed', 'f', 1, { taskId: 't' }), ['changes', 'snooze']],
    [it('failed', 'f', 1, { jobId: 'j' }), ['read', 'snooze']],
    [it('done', 'd', 1), ['read']],
    [it('cron', 'c', 1), ['read']]
  ])('%#', (item, expected) => {
    expect(actionsForItem(item)).toEqual(expected)
  })
})

describe('isTodo', () => {
  test('takes the whole item', () => {
    expect(isTodo(it('failed', 'f', 1))).toBe(true)
    expect(isTodo(it('failed', 'f', 1, { taskId: 't' }))).toBe(true)
    expect(isTodo(it('approval', 'a', 1, { closed: { at: 1, reason: 'answered' } }))).toBe(false)
  })
})

describe('filterInbox', () => {
  const items = [
    it('blocked', 'b', NOW, { taskId: 't' }),
    it('ask', 'k', NOW, { ask: ask() }),
    it('chat-approval', 'clar', NOW, { request: { method: 'clarify' } }),
    it('chat-approval', 'appr', NOW, { request: { method: 'approval' } }),
    it('approval', 'rev', NOW, { taskId: 't' }),
    it('stuck', 's', NOW),
    it('failed', 'f', NOW, { taskId: 't' }),
    it('blocked', 'z', NOW, { taskId: 't', snoozedUntil: 'activity' })
  ]
  const keys = (f: Parameters<typeof filterInbox>[1]) => filterInbox(items, f, NOW).map((i) => i.key).sort()
  test('question returns blocked + ask + clarify chat-approval only', () => expect(keys('question')).toEqual(['b', 'clar', 'k']))
  test('approval', () => expect(keys('approval')).toEqual(['appr', 'rev']))
  test('stuck, failed, snoozed', () => {
    expect(keys('stuck')).toEqual(['s'])
    expect(keys('failed')).toEqual(['f'])
    expect(keys('snoozed')).toEqual(['z'])
  })
  test('all is the unsnoozed todo list', () => expect(keys('all')).toHaveLength(7))
})

describe('snoozeOptions', () => {
  test('hides "Ma 18-ig" after 18:00', () => {
    const o = snoozeOptions(new Date(2026, 11, 8, 18, 5).getTime())
    expect(o.map((x) => x.label)).toEqual(['Until 9 tomorrow', 'Until something new happens'])
  })
  test('offers three options before 18:00, tomorrow 9:00 local', () => {
    const o = snoozeOptions(new Date(2026, 11, 8, 10, 0).getTime())
    expect(o.map((x) => x.label)).toEqual(['Until 9 tomorrow', 'Until 6 pm today', 'Until something new happens'])
    expect(o[0].until).toBe(new Date(2026, 11, 9, 9, 0).getTime() / 1000)
    expect(o[1].until).toBe(new Date(2026, 11, 8, 18, 0).getTime() / 1000)
    expect(o[2].until).toBe('activity')
  })
  test('tomorrow 9:00 is wall-clock across the month end', () => {
    expect(snoozeOptions(new Date(2026, 11, 31, 20, 0).getTime())[0].until).toBe(new Date(2027, 0, 1, 9, 0).getTime() / 1000)
  })
})

describe('isHumanCreator', () => {
  test.each([['user', true], ['dashboard', true], [null, true], [undefined, true], ['', true], ['default', false], ['basil', false], ['auto-decomposer', false]])('%s', (c, expected) => {
    expect(isHumanCreator(c as string | null | undefined)).toBe(expected)
  })
})

describe('guest-join', () => {
  const join = it('guest-join', 'guest-join:j1', 1, { who: 'Anna', joinRequest: 'j1' })
  test('is a to-do, before the other approvals', () => {
    expect(isTodo(join)).toBe(true)
    const approval = it('approval', 'rev', 0, { taskId: 't' })
    expect(groupInbox([approval, join], NOW).todo).toEqual([join, approval])
    expect(filterInbox([approval, join], 'approval', NOW)).toEqual([join, approval])
    expect(filterInbox([join], 'question', NOW)).toEqual([])
  })
  test('is answered with its own buttons, and is not a subject to talk over', () => {
    expect(actionsForItem(join)).toEqual(['snooze'])
    expect(canDiscuss(join)).toBe(false)
    expect(canCloseWithoutAnswer(join)).toBe(false)
  })
  test('says who wants what', () => {
    const named = { ...join, title: 'x', titleKey: GUEST_JOIN_TITLE }
    expect(subjectOf(named)).toBe('Wants to join your bots')
    expect(reasonOf(named)).toBe('Asks to join')
    expect(senderOf({ ...named, who: 'cron' }, (n) => `bot ${n}`)).toBe('cron')
  })
})

describe('project', () => {
  const proposal = it('project', 'project:pp_1', 1, { titleKey: PROJECT_PROPOSAL_TITLE, titleParams: { name: 'Webshop' }, summary: 'Sells bread.', proposal: 'pp_1' })
  test('is a to-do among the approvals that cannot be closed without an answer', () => {
    expect(isTodo(proposal)).toBe(true)
    expect(filterInbox([proposal], 'approval', NOW)).toEqual([proposal])
    expect(actionsForItem(proposal)).toEqual(['reject', 'snooze'])
    expect([canCloseWithoutAnswer(proposal), canDiscuss(proposal)]).toEqual([false, false])
  })
  test('says who wants what', () => {
    expect([reasonOf(proposal), subjectOf(proposal), previewOf(proposal)]).toEqual(['Waiting for your approval', 'New project: Webshop', 'Sells bread.'])
  })
})

describe('cronMissed (spec 2026-12-18 decision 3)', () => {
  const missed = it('cronMissed', 'cron-missed:kuto/m1', 1, { who: 'cron', titleKey: 'inbox.cronMissed.title', titleParams: { job: 'Reggeli' }, summaryKey: 'inbox.cronMissed.summary', summaryParams: { bot: 'kuto', machine: 'Mac' }, cronMissed: { profile: 'kuto', uid: 'm1', due: 1_000, home: 'mac' } })
  test('a to-do with its two buttons and a snooze; it cannot be closed without an answer or talked over', () => {
    expect(isTodo(missed)).toBe(true)
    expect(priorityOf(missed)).toBe(2)
    expect(actionsForItem(missed)).toEqual(['runHere', 'moveHere', 'snooze'])
    expect([canCloseWithoutAnswer(missed), canDiscuss(missed)]).toEqual([false, false])
  })
  test('says what was missed, in plain words, without the engine', () => {
    expect([reasonOf(missed), subjectOf(missed), senderOf(missed, (n) => n)]).toEqual(['Missed a run', 'A run was missed: Reggeli', 'Scheduled job'])
    expect(previewOf(missed)).toMatch(/kuto.*Mac/)
    expect(previewOf(missed)).not.toMatch(/hermes/i)
  })
})

describe('notice items', () => {
  const notice = it('notice', 'notice:channels-removed', at(2026, 10, 20, 9, 0), { who: 'nisso', title: 'T', summary: 'S' })
  test('are information only: read is the one action, no badge', () => {
    expect(isTodo(notice)).toBe(false)
    expect(priorityOf(notice)).toBeNull()
    expect(actionsForItem(notice)).toEqual(['read'])
    expect(badgeCount([notice], NOW)).toBe(0)
  })
  test('stay among the information until read, also after the day they came', () => {
    expect(groupInbox([notice], NOW).info).toEqual([notice])
    expect(groupInbox([{ ...notice, kind: 'skill' }], NOW).info).toEqual([])
  })
  test('come from the app', () => {
    expect([reasonOf(notice), senderOf(notice, (n) => n)]).toEqual(['Notice', 'Nisso'])
  })
})
