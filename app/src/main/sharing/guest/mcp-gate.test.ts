// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { GuestToolCall, OfferedServer } from '../../../shared/sharing-protocol'
import { FakeClock } from './fake-host'
import { judge, TURN_MAX_MS, TurnWindows } from './mcp-gate'

const call = (o: Partial<GuestToolCall> = {}): GuestToolCall => ({ id: 'c1', session: 's1', key: 'k1', server: 'echo', tool: 'echo', args: {}, ...o })
const offered: OfferedServer[] = [{ name: 'echo', tools: [{ name: 'echo', description: '', inputSchema: {}, readOnly: true }, { name: 'env', description: '', inputSchema: {}, readOnly: false }] }]

let turns = 0
/** Sent, and its turn started. */
function running(w: TurnWindows, connection: string, session: string, key: string): void {
  w.sent(connection, session, key, w.since(connection, session), 'b1')
  w.started(connection, session, `r${++turns}`)
}

describe('TurnWindows', () => {
  it('final review, Minor 5: a start without a turn id is the engine\'s: it takes no queued key, nor does its second announcement', () => {
    const w = new TurnWindows(new FakeClock())
    w.sent('a', 's1', 'k1', w.since('a', 's1'), 'b1')
    w.started('a', 's1', null) // a background job's turn, announced twice
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    w.started('a', 's1', 'tb')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    w.ended('a', 's1')
    w.started('a', 's1', 't1') // the guest's message
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
    w.started('a', 's1', 't1') // the same turn again
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
  })

  it('final review, Minor 5: a submit answered after an engine\'s turn began does not take that turn', () => {
    const w = new TurnWindows(new FakeClock())
    const since = w.since('a', 's1')
    w.started('a', 's1', null)
    w.sent('a', 's1', 'k1', since, 'b1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    w.ended('a', 's1')
    w.started('a', 's1', 't1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
  })

  it('final review, Important 2: a key is held only for the bot whose conversation it was sent in', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
    expect(w.holds('a', 's1', 'k1', 'b2')).toBe(false)
  })

  it('holds only a key this app sent, whose turn runs, in its own session and connection', () => {
    const w = new TurnWindows(new FakeClock())
    w.sent('a', 's1', 'k1', w.since('a', 's1'), 'b1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false) // queued: its turn has not started
    w.started('a', 's1', 't2')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
    expect(w.holds('a', 's1', 'k2', 'b1')).toBe(false)
    expect(w.holds('a', 's2', 'k1', 'b1')).toBe(false)
    expect(w.holds('b', 's1', 'k1', 'b1')).toBe(false)
  })

  it('a queued key runs at the next start; an end drops the turn that ended, not a queued one', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    w.sent('a', 's1', 'k2', w.since('a', 's1'), 'b1')
    w.ended('a', 's1')
    w.ended('a', 's1') // an error after message.complete of the same turn
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    expect(w.holds('a', 's1', 'k2', 'b1')).toBe(false)
    w.started('a', 's1', 't3')
    expect(w.holds('a', 's1', 'k2', 'b1')).toBe(true)
  })

  it('the guest stops: every key goes', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    w.sent('a', 's1', 'k2', w.since('a', 's1'), 'b1')
    w.stopped('a', 's1')
    w.started('a', 's1', 't4')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    expect(w.holds('a', 's1', 'k2', 'b1')).toBe(false)
  })

  it('a turn that started before the submit was answered is that submit\'s', () => {
    const w = new TurnWindows(new FakeClock())
    const since = w.since('a', 's1')
    w.started('a', 's1', 't5')
    w.sent('a', 's1', 'k1', since, 'b1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
  })

  it('a turn that started and ended before the submit was answered is over', () => {
    const w = new TurnWindows(new FakeClock())
    const since = w.since('a', 's1')
    w.started('a', 's1', 't6')
    w.ended('a', 's1')
    w.sent('a', 's1', 'k1', since, 'b1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    w.started('a', 's1', 't7') // another turn, of nobody's key
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
  })

  it('a turn of nobody\'s (a background job) that started before the submit was asked is not the key\'s', () => {
    const w = new TurnWindows(new FakeClock())
    w.started('a', 's1', 't8')
    const since = w.since('a', 's1')
    w.sent('a', 's1', 'k1', since, 'b1')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    w.ended('a', 's1')
    w.started('a', 's1', 't9')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
  })

  it('a key sent twice is one turn', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    w.sent('a', 's1', 'k1', w.since('a', 's1'), 'b1')
    w.ended('a', 's1')
    w.started('a', 's1', 't10')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
  })

  it('a dropped connection holds nothing, the others stay', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    running(w, 'b', 's1', 'k2')
    w.dropped('a')
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    expect(w.holds('b', 's1', 'k2', 'b1')).toBe(true)
  })

  it('at most 30 minutes after the submit, with no end seen', () => {
    const clock = new FakeClock()
    const w = new TurnWindows(clock)
    running(w, 'a', 's1', 'k1')
    clock.advance(TURN_MAX_MS - 1)
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(true)
    clock.advance(1)
    expect(w.holds('a', 's1', 'k1', 'b1')).toBe(false)
    expect(TURN_MAX_MS).toBe(30 * 60_000)
  })

  it('a session that the host renamed is the same one', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    expect(w.alias('a', 's1', 's1b')).toBe(true)
    expect(w.holds('a', 's1b', 'k1', 'b1')).toBe(true)
    expect(w.viewOf('a', 's1b')).toBe('s1')
    w.ended('a', 's1')
    expect(w.holds('a', 's1b', 'k1', 'b1')).toBe(false)
  })

  it('no alias onto a session that is another conversation', () => {
    const w = new TurnWindows(new FakeClock())
    running(w, 'a', 's1', 'k1')
    running(w, 'a', 's2', 'k2')
    expect(w.alias('a', 's1', 's2')).toBe(false)
    expect(w.holds('a', 's2', 'k1', 'b1')).toBe(false)
    expect(w.holds('a', 's2', 'k2', 'b1')).toBe(true)
    expect(w.alias('a', 's1', 's9')).toBe(true)
    expect(w.alias('a', 's2', 's9')).toBe(false) // taken by s1 already
    expect(w.viewOf('a', 's9')).toBe('s1')
  })
})

describe('judge', () => {
  it('a server or a tool that was not offered', () => {
    expect(judge({ offered, always: {}, inTurn: true }, call({ server: 'other' }))).toEqual({ refuse: 'notOffered' })
    expect(judge({ offered, always: {}, inTurn: true }, call({ tool: 'hang' }))).toEqual({ refuse: 'notOffered' })
  })

  it('out of the guest\'s turn, even for a tool allowed for good', () => {
    expect(judge({ offered, always: { echo: ['echo'] }, inTurn: false }, call())).toEqual({ refuse: 'notInTurn' })
  })

  it('asks, unless the guest said "always" for that tool; a read-only hint never skips the question', () => {
    expect(judge({ offered, always: {}, inTurn: true }, call())).toEqual({ ask: true })
    expect(judge({ offered, always: { echo: ['env'] }, inTurn: true }, call())).toEqual({ ask: true })
    expect(judge({ offered, always: { echo: ['echo'] }, inTurn: true }, call())).toEqual({ run: true })
    expect(judge({ offered, always: { other: ['echo'] }, inTurn: true }, call())).toEqual({ ask: true })
  })

  it('a name such as __proto__ is no key of "always"', () => {
    expect(judge({ offered, always: {}, inTurn: true }, call({ server: '__proto__' }))).toEqual({ refuse: 'notOffered' })
  })
})
