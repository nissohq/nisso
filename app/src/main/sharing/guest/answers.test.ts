// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PUSH, VALUES } from './answers'
import { fakeBot, fakeOpened } from './fake-host'

describe("what a host says of the guest's own MCP servers", () => {
  it('an older host says nothing of them: not allowed, none on offer', () => {
    const { guestMcp: _, ...rules } = fakeBot().rules
    const hello = VALUES.hello.parse({ protocol: 1, hostName: 'G', guestName: 'A', expiresAt: null, bots: [{ ...fakeBot(), rules }] })
    expect(hello.bots[0].rules.guestMcp).toBe(false)
    const { guestTools: __, ...opened } = fakeOpened()
    expect(VALUES.open.parse(opened).guestTools).toBe(false)
  })

  it('a newer one says so', () => {
    const bot = fakeBot({ rules: { ...fakeBot().rules, guestMcp: true } })
    expect(VALUES.hello.parse({ protocol: 1, hostName: 'G', guestName: 'A', expiresAt: null, bots: [bot] }).bots[0].rules.guestMcp).toBe(true)
    expect(VALUES.open.parse(fakeOpened({ guestTools: true })).guestTools).toBe(true)
    expect(VALUES.mcpOffer.parse({ tools: 3 })).toEqual({ tools: 3 })
    expect(VALUES.mcpResult.parse('anything')).toBeNull()
  })

  it('its pushes', () => {
    const call = { id: 'c1', session: 's1', key: 'k1', server: 'agenda', tool: 'list_events', args: { day: 'ma' } }
    for (const p of [{ type: 'mcpCall', share: 'aaaa000000000001', call }, { type: 'mcpCancel', call: 'c1' }, { type: 'guestTools', session: 's1' }]) expect(PUSH.parse(p)).toEqual(p)
    for (const bad of [{ server: '../x' }, { tool: 'a b' }, { args: [] }, { args: null }, { key: '' }, { id: 'a/b' }])
      expect(PUSH.safeParse({ type: 'mcpCall', share: 'aaaa000000000001', call: { ...call, ...bad } }).success, JSON.stringify(bad)).toBe(false)
  })

  it('a share named __proto__ is no share: such a bot is left out, and pushes and conversations naming it are refused', () => {
    const proto = fakeBot({ share: '__proto__' })
    expect(VALUES.hello.parse({ protocol: 1, hostName: 'G', guestName: 'A', expiresAt: null, bots: [fakeBot(), proto] }).bots.map((b) => b.share)).toEqual(['aaaa000000000001'])
    const call = { id: 'c1', session: 's1', key: 'k1', server: 'agenda', tool: 'list_events', args: {} }
    expect(PUSH.safeParse({ type: 'mcpCall', share: '__proto__', call }).success).toBe(false)
    expect(VALUES.open.safeParse(fakeOpened({ share: '__proto__' })).success).toBe(false)
  })
})
