// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { APP_TICKET_IDLE_MS, APP_TICKET_MAX_MS, MAX_APP_TICKETS_PER_DEVICE, MAX_APP_TICKET_TOMBSTONES, createAppTickets } from './appTickets'

const MIN = 60_000
const randomTicket = () => randomBytes(32).toString('base64url')

function clocked() {
  let t = 1_000_000
  const tickets = createAppTickets({ now: () => t })
  return { tickets, at: (ms: number) => void (t = 1_000_000 + ms) }
}

describe('app tickets', () => {
  it('uses 10 minutes of idle time, 1 hour at most, 50 per device', () => {
    expect(APP_TICKET_IDLE_MS).toBe(10 * MIN)
    expect(APP_TICKET_MAX_MS).toBe(60 * MIN)
    expect(MAX_APP_TICKETS_PER_DEVICE).toBe(50)
  })

  it('issue/check round trip', () => {
    const { tickets } = clocked()
    const { ticket, expiresAt } = tickets.issue('dev1', 'alpha', 3)
    // 32 random bytes, base64url.
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(ticket, 'base64url')).toHaveLength(32)
    // Nothing of a session goes in: the ticket is the device's.
    expect(tickets.issue.length).toBe(3)
    expect(expiresAt).toBe(1_000_000 + 10 * MIN)
    expect(tickets.check(ticket)).toEqual({ deviceId: 'dev1', slug: 'alpha', version: 3 })
    expect(tickets.issue('dev1', 'alpha', 3).ticket).not.toBe(ticket)
  })

  it('an unknown, malformed or altered ticket is nothing', () => {
    const { tickets } = clocked()
    const { ticket } = tickets.issue('dev1', 'alpha', 3)
    const other = ticket.slice(0, -1) + (ticket.endsWith('A') ? 'B' : 'A')
    for (const t of [other, '', 'x', ticket + 'A', ticket.slice(1), 'A'.repeat(43), '../' + ticket])
      expect(tickets.check(t), t).toBeNull()
  })

  it('idle ticket expires', () => {
    const { tickets, at } = clocked()
    const { ticket } = tickets.issue('dev1', 'alpha', 3)
    at(10 * MIN + 1)
    expect(tickets.check(ticket)).toBeNull()
    // Gone for good, not only late.
    at(0)
    expect(tickets.check(ticket)).toBeNull()
  })

  it('use renews it, but never past 1 h', () => {
    const { tickets, at } = clocked()
    const { ticket } = tickets.issue('dev1', 'alpha', 3)
    for (let m = 9; m <= 54; m += 9) {
      at(m * MIN)
      expect(tickets.check(ticket), `${m} min`).not.toBeNull()
    }
    at(59 * MIN)
    expect(tickets.check(ticket)).not.toBeNull()
    at(60 * MIN + 1)
    expect(tickets.check(ticket)).toBeNull()
  })

  it('endDevice drops its tickets', () => {
    const { tickets } = clocked()
    const a = tickets.issue('dev1', 'alpha', 3).ticket
    const b = tickets.issue('dev1', 'beta', 1).ticket
    const c = tickets.issue('dev2', 'alpha', 3).ticket
    tickets.endDevice('dev1')
    expect(tickets.check(a)).toBeNull()
    expect(tickets.check(b)).toBeNull()
    expect(tickets.check(c)).not.toBeNull()
  })

  it('51st ticket drops the oldest', () => {
    const { tickets } = clocked()
    const mine = Array.from({ length: 51 }, (_, i) => tickets.issue('dev1', `app-${i}`, 1).ticket)
    const theirs = tickets.issue('dev2', 'alpha', 1).ticket
    expect(tickets.check(mine[0])).toBeNull()
    for (const t of mine.slice(1)) expect(tickets.check(t)).not.toBeNull()
    expect(tickets.check(theirs)).not.toBeNull()
  })

  it('wasIssued: a ticket that ended (expired, ended, dropped) is remembered for an hour, one never issued is not', () => {
    const { tickets, at } = clocked()
    const live = tickets.issue('dev1', 'alpha', 3).ticket
    const idle = tickets.issue('dev1', 'alpha', 3).ticket
    const ended = tickets.issue('dev2', 'alpha', 3).ticket
    expect(tickets.wasIssued(live)).toBe(true)
    at(9 * MIN)
    tickets.check(live)
    at(10 * MIN + 1)
    // Seen expired, or found expired by a sweep: remembered either way.
    expect(tickets.check(idle)).toBeNull()
    tickets.endDevice('dev2')
    for (const t of [live, idle, ended]) expect(tickets.wasIssued(t), t).toBe(true)
    // wasIssued never renews nor brings one back.
    expect(tickets.check(ended)).toBeNull()
    for (const t of [randomTicket(), 'x', '']) expect(tickets.wasIssued(t), t).toBe(false)
    // An hour after it ended a ticket is forgotten.
    at(10 * MIN + 1 + 60 * MIN + 1)
    expect(tickets.wasIssued(idle)).toBe(false)
    expect(tickets.wasIssued(ended)).toBe(false)
  })

  it('a dropped (51st) ticket is remembered; the memory of a device is bounded', () => {
    const { tickets } = clocked()
    const mine = Array.from({ length: 51 }, (_, i) => tickets.issue('dev1', `app-${i}`, 1).ticket)
    expect(tickets.check(mine[0])).toBeNull()
    expect(tickets.wasIssued(mine[0])).toBe(true)
    expect(MAX_APP_TICKET_TOMBSTONES).toBe(MAX_APP_TICKETS_PER_DEVICE)
    const many = Array.from({ length: MAX_APP_TICKET_TOMBSTONES + 1 }, () => tickets.issue('dev2', 'alpha', 1).ticket)
    tickets.endDevice('dev2')
    expect(tickets.wasIssued(many[0])).toBe(false)
    for (const t of many.slice(2)) expect(tickets.wasIssued(t)).toBe(true)
  })
})
