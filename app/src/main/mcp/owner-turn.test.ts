// @vitest-environment node
import { EventEmitter } from 'node:events'
import { expect, it } from 'vitest'
import { OwnerTurns } from './owner-turn'

function setup() {
  let now = 1_000_000
  const profiles: Record<string, string> = { s1: 'mira', s2: 'nim' }
  const chat = Object.assign(new EventEmitter(), { profileOf: (id: string) => profiles[id] })
  const turns = new OwnerTurns(chat, { now: () => now, sleep: async () => undefined })
  const event = (storedId: string, type: string, payload: object = {}) => chat.emit('event', { storedId, type, payload })
  const start = (storedId: string, tool_id: string, name = 'mcp__nisso__vps_status') => event(storedId, 'tool.start', { tool_id, name })
  return { turns, event, start, tick: (ms: number) => void (now += ms) }
}

it('a call running in the conversation the owner writes in here is accepted, once', async () => {
  const { turns, start } = setup()
  turns.said('s1', 'desk')
  start('s1', 't1')
  expect(await turns.claim('mira', 'vps_status')).toBe('s1')
  // A cron run of the same bot cannot ride on the same call.
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
})

it('refused: no call seen in a conversation (cron, task, messaging app, another machine)', async () => {
  const { turns } = setup()
  turns.said('s1', 'desk')
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
})

it('refused: the last message came from the phone, or never from here', async () => {
  const { turns, start } = setup()
  start('s1', 't1')
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
  turns.said('s1', 'desk')
  turns.said('s1', 'elsewhere')
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
  turns.said('s1', 'desk')
  expect(await turns.claim('mira', 'vps_status')).toBe('s1')
})

it('refused: another bot, another tool, an ended call, an ended turn, an old message', async () => {
  const { turns, start, event, tick } = setup()
  turns.said('s1', 'desk')
  start('s1', 't1')
  expect(await turns.claim('nim', 'vps_status')).toBeNull()
  expect(await turns.claim('mira', 'vps_propose')).toBeNull()
  event('s1', 'tool.complete', { tool_id: 't1' })
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
  start('s1', 't2')
  event('s1', 'message.complete')
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
  tick(3 * 3600_000)
  start('s1', 't3')
  expect(await turns.claim('mira', 'vps_status')).toBeNull()
})

it('the screen is in use while a bot works it, and shortly after', () => {
  const { turns, start, event, tick } = setup()
  expect(turns.screenInUse()).toBe(false)
  start('s2', 'c1', 'computer_use')
  expect(turns.screenInUse()).toBe(true)
  event('s2', 'tool.complete', { tool_id: 'c1' })
  expect(turns.screenInUse()).toBe(true)
  tick(3001)
  expect(turns.screenInUse()).toBe(false)
})
