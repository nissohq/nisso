import { getI18n } from 'react-i18next'
import type { BoardCard } from '../kanban/Card'
import { groupForList, needOf, shortStamp, tabCounts, tabOf, taskMeta, whenText, type ListTab } from './taskMeta'

const NOW = 1_800_000_000
const t = getI18n().t.bind(getI18n())
const card = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: 't1', title: 'Title', assignee: 'Vesper', status: 'todo', comment_count: 0, latest_summary: null, board: 'acme-web', boardName: 'acme-web', ...over
})

test('tab filter: Active = not done, For you kell = review + blocked, Done = done', () => {
  const by = (s: string, t: ListTab) => tabOf(card({ status: s }), t)
  expect(by('running', 'active')).toBe(true)
  expect(by('done', 'active')).toBe(false)
  expect(by('review', 'you')).toBe(true)
  expect(by('blocked', 'you')).toBe(true)
  expect(by('running', 'you')).toBe(false)
  expect(by('done', 'done')).toBe(true)
  expect(by('todo', 'done')).toBe(false)
})

test('tab counts', () => {
  const cards = [card({ status: 'review' }), card({ status: 'blocked' }), card({ status: 'done' }), card({ status: 'todo' })]
  expect(tabCounts(cards)).toEqual({ active: 3, you: 2, done: 1 })
})

test('groups follow the fixed status order and skip empty ones', () => {
  const cards = [card({ id: 'a', status: 'done' }), card({ id: 'b', status: 'running' }), card({ id: 'c', status: 'review' }), card({ id: 'd', status: 'todo' }), card({ id: 'e', status: 'weird' })]
  const g = groupForList(cards, 'done', t)
  expect(g.map((x) => x.status)).toEqual(['done'])
  expect(groupForList(cards, 'active', t).map((x) => [x.label, x.items.length])).toEqual([['In review', 1], ['Running', 1], ['To do', 1], ['weird', 1]])
})

test('when text per status', () => {
  expect(whenText(card({ status: 'review', completed_at: NOW - 3600 }), NOW * 1000, t, 'hu')).toBe('done 1 h ago')
  expect(whenText(card({ status: 'blocked', started_at: NOW - 86400 }), NOW * 1000, t, 'hu')).toBe('blocked since yesterday')
  expect(whenText(card({ status: 'blocked', started_at: NOW - 7200 }), NOW * 1000, t, 'hu')).toBe('blocked 2 h ago')
  expect(whenText(card({ status: 'running', started_at: NOW - 300 }), NOW * 1000, t, 'hu')).toBe('started 5 min ago')
  expect(whenText(card({ status: 'ready', created_at: NOW - 86400 }), NOW * 1000, t, 'hu')).toBe('yesterday')
  expect(whenText(card({ status: 'todo' }), NOW * 1000, t, 'hu')).toBe('')
})

test('meta line joins bot, board, when and comments', () => {
  expect(taskMeta(card({ status: 'review', completed_at: NOW - 3600, comment_count: 3 }), NOW * 1000, t, 'hu')).toBe('Vesper · acme-web · done 1 h ago · 3 comments')
  expect(taskMeta(card({ assignee: null }), NOW * 1000, t, 'hu')).toBe('acme-web')
})

test('need line: review asks to check, blocked shows the reason when known', () => {
  expect(needOf(card({ status: 'review' }), t)).toEqual({ text: 'Needs you: review the result', fix: 'Review', tone: 'warn' })
  expect(needOf(card({ status: 'blocked' }), t)).toEqual({ text: 'Blocked', fix: 'Reply', tone: 'bad' })
  expect(needOf(card({ status: 'blocked', latest_summary: 'No permission. Add the bot to it.' }), t)?.text).toBe('Blocked: No permission')
  expect(needOf(card({ status: 'running' }), t)).toBeNull()
})

test('shortStamp: ma + time today, short date + time otherwise', () => {
  const now = new Date(2026, 11, 9, 12, 0).getTime()
  expect(shortStamp(new Date(2026, 11, 9, 9, 2).getTime() / 1000, now, t, 'hu')).toBe('today 9:02')
  expect(shortStamp(new Date(2026, 11, 8, 14, 20).getTime() / 1000, now, t, 'hu')).toBe('dec. 8. 14:20')
})
