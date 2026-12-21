import { describe, expect, it } from 'vitest'
import { MACHINE_TEXT, splitHeadline } from './owner-text'

// The block reason of 2026-12-19, as the bot wrote it after its question was refused.
const REFUSED =
  'ask_owner failed twice ("Looking up the task failed"), so this is the question itself. Daily Nisso pack 2026-12-19: tick what can go out. ' +
  'Full texts: ~/Documents/Nisso/daily/2026-12-19.md. To change something, change it in the file, I post that. Items (multi-select): ' +
  'R1 Reddit r/AI_Agents 1yn8qwj: undo-based approval line | R2 Reddit r/AI_Agents 1yn5t3x: rules that actually stuck | X1 @nissohq: release post.'

describe('splitHeadline', () => {
  it('a short text is its own headline', () => {
    expect(splitHeadline('  Can the pack go out?  ')).toEqual({ head: 'Can the pack go out?', rest: '' })
  })
  it('a long text shows its first sentence written for the owner, and the rest folds away', () => {
    const { head, rest } = splitHeadline(REFUSED)
    expect(head).toBe('Daily Nisso pack 2026-12-19: tick what can go out.')
    expect(rest.startsWith('ask_owner failed twice')).toBe(true)
    expect(rest).toContain('Full texts: ~/Documents/Nisso/daily/2026-12-19.md.')
    expect(rest).not.toContain('tick what can go out')
  })
  it('a short first paragraph is the headline of a long text', () => {
    const more = 'More detail. '.repeat(40)
    expect(splitHeadline(`Force-push is not allowed, so the PR is not open.\n\n${more}`)).toEqual({
      head: 'Force-push is not allowed, so the PR is not open.',
      rest: more.trim()
    })
  })
  it('a long text with no sentence to show stays whole', () => {
    const text = 'x'.repeat(400)
    expect(splitHeadline(text)).toEqual({ head: text, rest: '' })
  })
})

describe('MACHINE_TEXT', () => {
  it.each(['ask_owner failed', 'call message_owner', 'task_id', 'ask_id', 'Task t_bf99865f', '{"type":"ask"}', 'needs_input'])('finds %s', (s) => {
    expect(MACHINE_TEXT.test(s)).toBe(true)
  })
  it.each(['Can the daily pack go out?', 'The letter t_', 'R1 Reddit r/AI_Agents', '~/Documents/daily/2026-12-19.md'])('leaves %s', (s) => {
    expect(MACHINE_TEXT.test(s)).toBe(false)
  })
})
