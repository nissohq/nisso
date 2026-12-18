import { expect, test } from 'vitest'
import { isEdgeTarget, isEdgeView, sameEdgeView } from './edge'

test('only a whole view is taken', () => {
  expect([{ kind: 'inbox' }, { kind: 'bot', profile: 'ember' }].map(isEdgeView)).toEqual([true, true])
  expect([null, 'inbox', {}, { kind: 'bot' }, { kind: 'bot', profile: '' }, { kind: 'x' }].map(isEdgeView)).toEqual([false, false, false, false, false, false])
})

test('only a whole target is taken; a new conversation has no id yet', () => {
  const ok = [{ kind: 'session', id: '', profile: 'ember' }, { kind: 'item', key: 'k' }, { kind: 'task', board: 'main', taskId: 't1' }, { kind: 'file', path: '/x' }]
  expect(ok.every(isEdgeTarget)).toBe(true)
  expect([null, {}, { kind: 'session', id: 's' }, { kind: 'item' }, { kind: 'task', board: 'main' }, { kind: 'file', path: 3 }].some(isEdgeTarget)).toBe(false)
})

test('the same view is recognised', () => {
  expect(sameEdgeView({ kind: 'bot', profile: 'a' }, { kind: 'bot', profile: 'a' })).toBe(true)
  expect(sameEdgeView({ kind: 'bot', profile: 'a' }, { kind: 'bot', profile: 'b' })).toBe(false)
  expect(sameEdgeView({ kind: 'bot', profile: 'a' }, { kind: 'inbox' })).toBe(false)
  expect(sameEdgeView({ kind: 'inbox' }, { kind: 'inbox' })).toBe(true)
  expect(sameEdgeView(null, { kind: 'inbox' })).toBe(false)
  expect(sameEdgeView(null, null)).toBe(true)
})
