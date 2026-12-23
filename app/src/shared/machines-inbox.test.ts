import { expect, test } from 'vitest'
import type { InboxItem } from './inbox'
import { allItems, otherKey, othersAsItems, readMachineState, readOpenKey, readOtherKey, sessionKey, taskKey } from './machines-inbox'

const item = (key: string, over: Partial<InboxItem> = {}): InboxItem => ({ key, kind: 'blocked', title: key, who: 'anna', at: 1, ...over })
const vps = (items: InboxItem[]) => [{ id: 'v1', kind: 'vps' as const, items, names: { anna: 'Anna' } }]

test('a key of another machine goes there and back, also with the marks in it', () => {
  expect(readOtherKey(otherKey('v1', 'a|b@c'))).toEqual({ machine: 'v1', key: 'a|b@c' })
  expect(readOtherKey('sync:x')).toBeNull()
  expect(readOtherKey('@|x')).toBeNull()
})

test('the items of the other machine come with its name and a key of their own', () => {
  const own = [item('k')]
  expect(allItems(own, vps([item('k')])).map((i) => [i.key, i.machine])).toEqual([['k', undefined], ['@v1|k', { id: 'v1', kind: 'vps', bot: 'Anna' }]])
  expect(allItems(own, [])).toBe(own)
})

test("the app's word on both machines is shown once; a bot's item with the same key is two", () => {
  const word = item('sync:tooBig:anna', { kind: 'homebase' })
  expect(othersAsItems([word, item('k')], vps([word, item('k')])).map((i) => i.key)).toEqual(['@v1|k'])
  expect(othersAsItems([], vps([word]))).toHaveLength(1)
})

test('what is not an item is left out, and what is not an answer is none', () => {
  expect(readMachineState({ items: [item('k'), { key: 1 }, null], busy: 'no', names: { a: 1, b: 'B' } })).toEqual({ v: 1, app: '', busy: null, items: [item('k')], names: { b: 'B' } })
  expect(readMachineState({ error: 'x' })).toBeNull()
})

test('the lists of the other machine: what is not a row is left out, and each opens by its key', () => {
  const session = { id: 's/1', profile: 'anna', title: 'S', at: 1 }
  const task = { board: 'b', id: 't1', title: 'T', status: 'running', assignee: null }
  const state = { items: [], names: {}, app: '1', busy: false }
  expect(readMachineState({ ...state, work: { sessions: [session, { id: 1 }], tasks: [task, null] } })?.work).toEqual({ sessions: [session], tasks: [task] })
  expect(readMachineState(state)?.work).toBeUndefined()
  expect(readOpenKey(sessionKey(session))).toEqual({ kind: 'session', of: 'anna', id: 's/1' })
  expect(readOpenKey(taskKey(task))).toEqual({ kind: 'task', of: 'b', id: 't1' })
  expect(readOpenKey('kanban:a:1')).toBeNull()
})
