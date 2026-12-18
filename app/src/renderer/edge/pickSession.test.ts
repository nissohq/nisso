import type { SessionListItem } from '../../shared/chat'
import type { InboxItem } from '../../shared/inbox'
import { pickSession, waitingSession } from './pickSession'

const NOW = 1_000_000
const item = (o: Partial<InboxItem>): InboxItem => ({ key: String(o.at), kind: 'chat-approval', title: 't', who: 'ember', at: NOW - 60, ...o })
const row = (id: string, lastActive: number | null, source: string | null = 'gui'): SessionListItem => ({ id, title: null, preview: null, lastActive, source, profile: 'ember' })

test('the conversation where the bot waits for an answer comes first, the newest of them', () => {
  const items = [item({ sessionId: 'old', at: NOW - 500 }), item({ sessionId: 'new', at: NOW - 5 }), item({ sessionId: 'theirs', who: 'nim', at: NOW })]
  expect(pickSession('ember', items, [row('last', NOW)], NOW)).toBe('new')
})

test('an item that does not wait, or has no conversation, does not count', () => {
  const items = [item({ kind: 'done', sessionId: 'd' }), item({ kind: 'blocked' }), item({ sessionId: 'snoozed', snoozedUntil: NOW + 100 })]
  expect(waitingSession('ember', items, NOW)).toBeNull()
  expect(pickSession('ember', items, [row('a', 5), row('b', 9)], NOW)).toBe('b')
})

test('runs are not conversations; with none left a new one starts', () => {
  expect(pickSession('ember', [], [row('run', 99, 'cron'), row('task', 98, 'kanban'), row('mine', 3)], NOW)).toBe('mine')
  expect(pickSession('ember', [], [row('run', 99, 'cron')], NOW)).toBeNull()
  expect(pickSession('ember', [], [row('undated', null)], NOW)).toBe('undated')
})
