// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempUserData } from '../engine/fixtures'
import { lineAt, lines, safeId, split, type Message, type Session } from './conversation-file'

const MB = 1024 * 1024

describe('lines', () => {
  const read = async (text: string, from = 0) => {
    const file = join(tempUserData(), 'lines')
    fs.writeFileSync(file, text)
    const found: [number, number, string][] = []
    for await (const l of lines(file, from)) found.push([l.start, l.end, l.data.toString()])
    return found
  }

  it('gives the position of each, in bytes, and leaves out blank ones', async () => {
    const all = await read('ž\n\nb\u2028\r\nc')
    expect(all).toEqual([
      [0, 3, 'ž'],
      [4, 10, 'b\u2028\r'],
      [10, 12, 'c']
    ])
    expect(await read('ž\n\nb\u2028\r\nc', 4)).toEqual(all.slice(1))
    expect(await read('')).toEqual([])
  })

  it('joins one that is longer than what is read at once', async () => {
    const long = 'x'.repeat(2.5 * MB)
    expect(await read(`a\n${long}\nb\n`)).toEqual([
      [0, 2, 'a'],
      [2, 3 + long.length, long],
      [3 + long.length, 5 + long.length, 'b']
    ])
  })
})

it('lineAt reads one again', async () => {
  const file = join(tempUserData(), 'lines')
  fs.writeFileSync(file, 'a\nbc\nd')
  expect((await lineAt(file, 2)).data.toString()).toBe('bc')
  await expect(lineAt(file, 6)).rejects.toThrow()
})

describe('split', () => {
  const say = (role: string, size: number, timestamp?: number): Message => ({ role, content: 'x'.repeat(size), ...(timestamp === undefined ? {} : { timestamp }) })
  const session = (messages: Message[], o = {}): Session => ({ id: 'a', title: 'T', started_at: 5, ended_at: 99, parent_session_id: 'p', input_tokens: 3, messages, ...o })

  it('leaves one within the limits as it is', async () => {
    const s = session([say('user', 10)])
    const { parts, dropped } = await split(s)
    expect(parts[0].session).toBe(s)
    expect(parts[0].bytes).toBe(JSON.stringify(s).length)
    expect([parts.length, dropped]).toEqual([1, 0])
    expect((await split(session(Array.from({ length: 10_000 }, () => say('user', 1))))).parts).toHaveLength(1)
    expect((await split(session(Array.from({ length: 10_001 }, () => say('user', 1))))).parts.map((p) => p.session.messages.length)).toEqual([9_000, 1_001])
  })

  it('never starts a part before the end of the one before it, also without or with mixed times', async () => {
    const { parts } = await split(session([say('user', 3 * MB, 50), say('user', 3 * MB, 20), say('user', 3 * MB), say('user', 3 * MB, 70)]))
    expect(parts.map((p) => [p.session.started_at, p.session.ended_at])).toEqual([
      [5, 50],
      [50, 50],
      [50, 50],
      [70, 99]
    ])
  })

  it('counts what is too big alone', async () => {
    expect(await split(session([say('user', 6 * MB)]))).toEqual({ parts: [], dropped: 1 })
    expect((await split(session([say('user', 1), say('tool', 6 * MB), say('user', 2)]))).parts.map((p) => p.session.messages.length)).toEqual([2])
  })
})

it('safeId keeps what the app can open', () => {
  expect(safeId('a.b:c-1')).toBe('a.b:c-1')
  for (const id of ['..', 'a/b', 'x'.repeat(201)]) expect(safeId(id)).toMatch(/^import-[0-9a-f]{32}$/)
})
