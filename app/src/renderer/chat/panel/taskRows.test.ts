import type { SessionTask, TaskDetail } from '../../../shared/home'
import { extraOf, metaOf, needOf, stateOf } from './taskRows'

const now = new Date('2026-12-09T10:50:00')
const ts = (s: string) => new Date(s).getTime() / 1000
const detail = (task: Partial<TaskDetail['task']>, events: TaskDetail['events'] = []): TaskDetail => ({
  task: { id: 't', title: 'T', status: 'review', ...task },
  comments: [],
  attachments: [],
  events
})
const t = (p: Partial<SessionTask>): SessionTask => ({ id: 't', board: 'b', title: 'T', assignee: 'Basil', priority: 2, status: 'review', ...p })

test('stateOf maps kanban statuses to the panel groups', () => {
  expect(['running', 'review', 'blocked', 'done', 'ready', 'triage', 'xyz'].map(stateOf)).toEqual(['running', 'review', 'blocked', 'done', 'todo', 'todo', 'todo'])
})

test('meta is "bot · P · when"; no owner reads "no owner"', () => {
  expect(metaOf(t({}), { when: 'done 10 min ago', reason: null })).toBe('Basil · P2 · done 10 min ago')
  expect(metaOf(t({ assignee: null, priority: null }))).toBe('no owner')
})

test('extraOf words the time per state', () => {
  expect(extraOf(detail({ status: 'review', completed_at: ts('2026-12-09T10:40:00') }), now).when).toBe('done 10 min ago')
  expect(extraOf(detail({ status: 'running', started_at: ts('2026-12-09T10:45:00') }), now).when).toBe('running since 5 min ago')
  expect(extraOf(detail({ status: 'done', completed_at: ts('2026-12-09T10:18:00') }), now).when).toBe('today 10:18 AM')
  expect(extraOf(detail({ status: 'blocked', started_at: ts('2026-12-08T09:00:00') }), now).when).toBe('stuck since yesterday')
})

test('a blocked task carries the last block reason; review asks the user to look', () => {
  const d = detail({ status: 'blocked' }, [{ id: 1, kind: 'blocked', payload: { reason: 'old reason' } }, { id: 2, kind: 'blocked', payload: { reason: 'no Meta access' } }])
  expect(needOf(t({ status: 'blocked' }), extraOf(d, now))).toEqual({ text: 'Stuck: no Meta access', tone: 'bad' })
  expect(needOf(t({ status: 'blocked' }))).toEqual({ text: 'Blocked', tone: 'bad' })
  expect(needOf(t({ status: 'review' }))).toEqual({ text: 'Your turn: review it', tone: 'warn' })
  expect(needOf(t({ status: 'running' }))).toBeNull()
})
