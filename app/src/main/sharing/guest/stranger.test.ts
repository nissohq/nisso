// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { StoredRow } from '../../../shared/chat'
import { GUEST_EVENTS } from '../../../shared/sharing-protocol'
import { applyEvent, rowsToMessages } from '../../../renderer/chat/model'
import { clarifyAnswer, clarifyNames, clarifyParams, eventPayload, rowsOf } from './stranger'

const row = (o: Partial<StoredRow> & Record<string, unknown> = {}): StoredRow => ({ id: 1, role: 'assistant', content: 'x', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000, ...o }) as StoredRow
const deep = (n: number): unknown => {
  let v: unknown = 'x'
  for (let i = 0; i < n; i++) v = { a: [v] }
  return v
}
const size = (v: unknown): number => JSON.stringify(v).length

describe('rows', () => {
  it('an ordinary one stays as it is', () => {
    const calls = [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }]
    const list = [
      row({ id: 1, role: 'user' }), row({ id: 2, reasoning: 'gondol', tool_calls: calls }),
      row({ id: 3, role: 'tool', tool_name: 'read_file', tool_call_id: 'c1' }), row({ id: 4, display_kind: 'hidden', display_content: 'y' })
    ]
    expect(rowsOf(list)).toEqual(list)
    expect(rowsOf([row({ tool_calls: JSON.stringify(calls) })])[0].tool_calls).toEqual(calls)
  })

  it('loses what nobody expects', () => {
    const [r] = rowsOf([row({ evil: 1, reasoning_details: deep(50_000), tool_calls: [{ id: 'c', function: { name: 'x', arguments: { path: 'a' } }, more: 1 }, 5, null] })])
    expect(r).toEqual({ ...row(), tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{"path":"a"}' } }] })
    expect(rowsOf([row({ role: 'evil' })])).toEqual([])
  })

  it('the same id twice would break the list on screen', () => {
    expect(rowsOf([row({ id: 1 }), row({ id: 1, content: 'y' }), row({ id: 2 })]).map((r) => r.id)).toEqual([1, 2])
    const call = { id: 'c', function: { name: 'x', arguments: '{}' } }
    expect(rowsOf([row({ id: 1, tool_calls: [call, call] }), row({ id: 2, tool_calls: [call] })]).flatMap((r) => r.tool_calls ?? [])).toEqual([call])
  })

  it('is cut where it would be endless', () => {
    const big = 'x'.repeat(3_000_000)
    const [r] = rowsOf([row({ content: big, reasoning: big, display_content: big, tool_calls: [{ id: big, function: { name: big, arguments: big } }] })])
    expect(size(r)).toBeLessThan(1_500_000)
    expect(rowsOf(Array.from({ length: 5000 }, (_, i) => row({ id: i })))).toHaveLength(1000)
  })

  it('all together are cut too: the newest stay', () => {
    const ids = (list: StoredRow[]) => rowsOf(list).map((r) => r.id)
    const many = (n: number, o: Partial<StoredRow>) => Array.from({ length: n }, (_, i) => row({ id: i + 1, ...o }))
    const text = ids(many(60, { content: 'x'.repeat(100_000) }))
    expect(text.length).toBeGreaterThan(15)
    expect(text.length).toBeLessThan(25)
    expect(text.at(-1)).toBe(60)
    const calls = rowsOf(Array.from({ length: 100 }, (_, i) => row({ id: i + 1, tool_calls: Array.from({ length: 100 }, (_, k) => ({ id: `${i}.${k}`, function: { name: 'x', arguments: '{}' } })) })))
    expect(calls.map((r) => r.id)).toEqual(Array.from({ length: 20 }, (_, i) => 81 + i))
    expect(ids(many(5000, {}))).toEqual(Array.from({ length: 1000 }, (_, i) => 4001 + i))
    // One is always let through, so that "older" gets on.
    expect(ids(many(3, { content: 'x'.repeat(200_000), reasoning: 'x'.repeat(200_000), tool_calls: Array.from({ length: 100 }, (_, k) => ({ id: `${k}`, function: { name: 'x', arguments: 'x'.repeat(20_000) } })) }))).toEqual([3])
  })

  it('a time that is none breaks no date', () => {
    for (const timestamp of [-1, 9e99, NaN, Infinity]) {
      const m = rowsToMessages(rowsOf([row({ timestamp })]))[0]
      expect(() => new Date(m.createdAt!).toISOString()).not.toThrow()
    }
  })

  it('the renderer takes whatever comes out', () => {
    const odd = [deep(10_000), [deep(10_000)], 'x', 5, null, '[[[', '{}', [{ function: 5 }], [{ id: deep(5_000), function: { name: deep(5_000), arguments: deep(5_000) } }]]
    for (const tool_calls of odd) expect(() => rowsToMessages(rowsOf([row({ tool_calls })]))).not.toThrow()
  })
})

describe('events', () => {
  it('each keeps what the renderer reads', () => {
    const keep: [string, object][] = [
      ['message.start', {}], ['message.delta', { text: 'a', offset: 3, segment: 1 }], ['message.interim', { text: 'a', already_streamed: true, segment: 2 }],
      ['message.complete', { text: 'a', reasoning: 'b', status: 'error' }], ['reasoning.delta', { text: 'a' }], ['reasoning.available', { text: 'a' }],
      ['tool.start', { tool_id: 't', name: 'read_file', args: { path: 'a' }, summary: 's', context: 'c' }],
      ['tool.complete', { tool_id: 't', name: 'read_file', result: 'ok', is_error: true, duration_s: 1.5 }],
      ['session.title', { title: 'Address' }], ['readonly', { readOnly: 'oldRules' }], ['error', {}], ['resync', {}], ['forwarded', {}]
    ]
    for (const [type, p] of keep) expect(eventPayload(type, p), type).toEqual(p)
    expect(keep.map(([t]) => t).concat('request.cancel').sort()).toEqual([...GUEST_EVENTS].sort())
  })

  it('and loses the rest: costs, pictures, paths of the host', () => {
    expect(eventPayload('message.complete', { text: 'a', usage: { cost_usd: 5 }, evil: 1 })).toEqual({ text: 'a' })
    expect(eventPayload('tool.complete', { tool_id: 5, result: { error: 'x' }, image_path: '/etc/passwd' })).toEqual({ tool_id: '5', result: '{"error":"x"}', is_error: true })
    expect(eventPayload('message.delta', { text: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: 'https://evil.com/x.png' }, 'b'] })).toEqual({ text: 'a\nb' })
    expect(eventPayload('error', { message: '/Users/host/x' })).toEqual({})
    expect(eventPayload('readonly', { readOnly: 'x' })).toEqual({ readOnly: 'elsewhere' })
    expect(eventPayload('session.title', { title: 'a\n\u0007b' + 'x'.repeat(999) })).toEqual({ title: expect.stringMatching(/^abx{498}$/) })
  })

  it('one that cannot be used is dropped', () => {
    expect(eventPayload('approval.request', {})).toBeNull()
    expect(eventPayload('__proto__', {})).toBeNull()
    expect(eventPayload('constructor', {})).toBeNull()
    expect(eventPayload('tool.start', { name: 'x' })).toBeNull()
  })

  it('nothing it can hold breaks the renderer, or is endless', () => {
    const odd = [undefined, null, 5, 'x', [], deep(10_000), 'x'.repeat(3_000_000), { toString: 1 }]
    for (const type of GUEST_EVENTS) {
      for (const v of odd) {
        const p = eventPayload(type, { text: v, offset: v, segment: v, reasoning: v, status: v, tool_id: 't', name: v, args: v, result: v, result_text: v, summary: v, context: v, duration_s: v, title: v })
        expect(size(p), type).toBeLessThan(1_500_000)
        expect(() => applyEvent([], { storedId: 's', type, payload: p }), type).not.toThrow()
        expect(() => eventPayload(type, v)).not.toThrow()
      }
    }
  })
})

describe('a question', () => {
  it('as the card reads it', () => {
    expect(clarifyParams({ question: 'Mi?', choices: ['a', 'a', 'b', 5] })).toEqual({ questions: [{ qid: 'q1', question: 'Mi?', choices: ['a', 'b', '5'] }] })
    expect(clarifyParams({ questions: [{ qid: 'x', question: 'A' }, { id: 7, question: 'B', evil: 1 }, null] })).toEqual({
      questions: [{ qid: 'q1', question: 'A', choices: [] }, { qid: 'q2', question: 'B', choices: [] }, { qid: 'q3', question: '', choices: [] }]
    })
  })

  it("the card gets names of ours, the host its own back", () => {
    const asked = JSON.parse('{"questions":[{"qid":"__proto__","question":"A"},{"id":"constructor","question":"B"},{"qid":"x","question":"C"},{"question":"D"}]}')
    expect(clarifyParams(asked).questions.map((q) => q.qid)).toEqual(['q1', 'q2', 'q3', 'q4'])
    const back = clarifyAnswer({ answers: { q1: 'a', q2: 'b', q3: 'c', q9: 'z' }, outcome: 'submitted' }, clarifyNames(asked))
    expect(JSON.stringify(back)).toBe('{"answers":{"__proto__":"a","constructor":"b","x":"c"},"outcome":"submitted"}')
    expect(clarifyAnswer({}, ['x'])).toEqual({})
    expect(clarifyAnswer(null, ['x'])).toEqual({})
  })

  it('whatever comes', () => {
    for (const v of [undefined, null, 5, 'x', [], deep(10_000), { questions: 'x' }, { questions: [deep(10_000)] }, { question: deep(10_000), choices: [deep(10_000)] }]) expect(() => clarifyParams(v)).not.toThrow()
    const many = clarifyParams({ questions: Array(1000).fill({ question: 'x'.repeat(100_000), choices: Array.from({ length: 1000 }, (_, i) => `${i}`.repeat(1000)) }) })
    expect(size(many)).toBeLessThan(2_000_000)
  })
})
