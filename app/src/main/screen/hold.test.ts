import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { ScreenHold, isComputerUseApproval, watchApprovals } from './hold'

const cu = { id: 'srq-1', method: 'approval', params: { command: 'computer_use: click "OK"', description: 'Allow computer_use to perform `click`?', choices: ['once', 'deny'] } }
const term = { id: 'srq-2', method: 'approval', params: { command: 'rm -rf ./tmp', description: 'Delete the cache', tool_name: 'terminal' } }

describe('computer_use approvals', () => {
  it('recognises them by tool name, command or description', () => {
    expect(isComputerUseApproval(cu)).toBe(true)
    expect(isComputerUseApproval({ id: 'x', method: 'approval', params: { tool_name: 'computer_use', command: 'x' } })).toBe(true)
    expect(isComputerUseApproval(term)).toBe(false)
    expect(isComputerUseApproval({ id: 'x', method: 'clarify', params: cu.params })).toBe(false)
  })
})

describe('Take over fallback (lease is Linux-only)', () => {
  it('tracks the held profiles', () => {
    const h = new ScreenHold()
    expect(h.isHeld('sage')).toBe(false)
    h.set('sage', true)
    expect(h.isHeld('sage')).toBe(true)
    expect(h.isHeld('vesper')).toBe(false)
    h.set('sage', false)
    expect(h.isHeld('sage')).toBe(false)
  })
  it('denies a computer_use approval while the profile is held, and only that', () => {
    const chat = Object.assign(new EventEmitter(), { respond: vi.fn(), profileOf: (id: string) => (id === 's1' ? 'sage' : id === 's2' ? 'vesper' : undefined) })
    const h = new ScreenHold()
    watchApprovals(chat, h)
    chat.emit('request', 's1', cu)
    expect(chat.respond).not.toHaveBeenCalled()
    h.set('sage', true)
    chat.emit('request', 's1', term)
    chat.emit('request', 's2', cu)
    chat.emit('request', 's9', cu)
    expect(chat.respond).not.toHaveBeenCalled()
    chat.emit('request', 's1', cu)
    expect(chat.respond).toHaveBeenCalledTimes(1)
    expect(chat.respond).toHaveBeenCalledWith('srq-1', { choice: 'deny' })
  })
  it('does not throw when the request is already gone', () => {
    const chat = Object.assign(new EventEmitter(), { respond: vi.fn(() => { throw new Error('gone') }), profileOf: () => 'sage' })
    const h = new ScreenHold()
    h.set('sage', true)
    watchApprovals(chat, h)
    expect(() => chat.emit('request', 's1', cu)).not.toThrow()
  })
})

describe('the hold ends by itself, like the browser’s explicit hold', () => {
  afterEach(() => vi.useRealTimers())

  it('5 min without Anna’s activity on the Mac gives it back; activity keeps it', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const changes: string[] = []
    const h = new ScreenHold((p) => changes.push(p))
    h.set('sage', true)
    expect(h.state()).toEqual({ sage: { endsAt: 1_000_000 + 300_000, refused: 0 } })
    vi.advanceTimersByTime(299_000)
    h.activity()
    vi.advanceTimersByTime(299_000)
    expect(h.isHeld('sage')).toBe(true)
    vi.advanceTimersByTime(1_001)
    expect(h.isHeld('sage')).toBe(false)
    expect(h.state()).toEqual({})
    expect(changes.length).toBeGreaterThan(1)
  })

  it('the window closed: 2 min grace', () => {
    vi.useFakeTimers()
    const h = new ScreenHold()
    h.set('sage', true)
    h.windowClosed()
    vi.advanceTimersByTime(120_001)
    expect(h.isHeld('sage')).toBe(false)
  })

  it('refusals are counted for the banner (and reset with the hold)', () => {
    const chat = Object.assign(new EventEmitter(), { respond: vi.fn(), profileOf: () => 'sage' })
    const changes: string[] = []
    const h = new ScreenHold((p) => changes.push(p))
    watchApprovals(chat, h)
    h.set('sage', true)
    chat.emit('request', 's1', cu)
    chat.emit('request', 's1', { ...cu, id: 'srq-9' })
    expect(h.state().sage.refused).toBe(2)
    h.set('sage', false)
    h.set('sage', true)
    expect(h.state().sage.refused).toBe(0)
  })
})
