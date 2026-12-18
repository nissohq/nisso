// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import cases from './forbidden-text.cases.json'
import { forbiddenText, GUEST_EVENTS, GUEST_MCP_LIMITS, GUEST_MCP_SERVER, GUEST_MCP_TIMES, GUEST_METHODS, GUEST_STATUS, makeInvite, MCP_NAME, parseInvite, parseOffer, type OfferedServer } from './sharing-protocol'
import { GUEST_WAITING } from './chat'
import { isRemote, parseRemote, remoteBot, remoteSession } from './sharing-guest'

const b64 = (v: unknown): string => 'nisso1.' + Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

describe('invite', () => {
  const url = 'https://anna-mac.tail1234.ts.net:19108'
  const code = 'Code-ő_9'
  const text = makeInvite(url, code)

  it('round trip', () => {
    expect(text).toMatch(/^nisso1\.[A-Za-z0-9_-]+$/)
    expect(text).toBe(b64({ u: url, c: code }))
    expect(parseInvite(text)).toEqual({ url, code })
  })

  it('spaces and line breaks do not matter', () => {
    expect(parseInvite(`  ${text.slice(0, 5)} ${text.slice(5, 20)}\r\n\t${text.slice(20)}\n`)).toEqual({ url, code })
  })

  it.each([
    'http://x.ts.net', 'https://evil.com', 'https://x.ts.net.evil.com', 'https://xts.net', 'https://ts.net', 'https://.ts.net', 'https://x.ts.net.',
    'https://anna:p@x.ts.net', 'https://anna@x.ts.net', 'https://evil.com/x.ts.net', 'https://evil.com#.ts.net', 'https://x.ts.net/a', 'https://x.ts.net/?a=1',
    'https://x.ts.net/#a', 'javascript:alert(1)//x.ts.net', 'file:///x.ts.net', 'x.ts.net', ''
  ])('refuses %s', (u) => {
    expect(parseInvite(b64({ u, c: 'x' }))).toBeNull()
    expect(parseInvite(b64({ u, c: 'x' }), true)).toBeNull()
  })

  it('a loopback address only in development', () => {
    const local = makeInvite('http://127.0.0.1:9785', 'x')
    expect(parseInvite(local)).toBeNull()
    expect(parseInvite(local, true)).toEqual({ url: 'http://127.0.0.1:9785', code: 'x' })
    for (const u of ['http://localhost:9785', 'http://127.0.0.1.evil.com', 'http://127.0.0.2', 'https://127.0.0.1']) expect(parseInvite(b64({ u, c: 'x' }), true), u).toBeNull()
  })

  it('a truncated one', () => {
    for (let n = 0; n < text.length; n++) expect(parseInvite(text.slice(0, n)), String(n)).toBeNull()
  })

  it('anything else', () => {
    for (const t of ['nisso2.' + text.slice(7), 'x' + text, text + '!', b64('null'), b64('[]'), b64('"x"'), b64({ u: url }), b64({ u: url, c: '' }), b64({ u: url, c: 1 }), b64({ u: 1, c: 'x' }), b64({ u: url, c: 'x'.repeat(100_000) })])
      expect(parseInvite(t), t.slice(0, 40)).toBeNull()
    expect(parseInvite(undefined as never)).toBeNull()
  })
})

// The cases are also fed to the engine itself (engine/engine-tests/test_forbidden_text.py).
describe('forbiddenText', () => {
  it.each(cases.command)('command: %j', (t) => expect(forbiddenText(t)).toBe('command'))
  it.each(cases.reference)('reference: %j', (t) => expect(forbiddenText(t)).toBe('reference'))
  it.each(cases.fine)('fine: %j', (t) => expect(forbiddenText(t)).toBeNull())

  it('the engine removes paste markers before it looks', () => {
    expect(forbiddenText('[200~/model x')).toBe('command')
    expect(forbiddenText('x00~@fi\x1b[200~le:y')).toBe('reference')
    expect(forbiddenText('\x1b[2\x1b[200~01~/model x')).toBe('command')
    expect(forbiddenText('\x1b[2\x1b[200~01~@file:x')).toBe('reference')
    expect(forbiddenText('01~ anna@pelda.hu')).toBeNull()
  })

  it('refuses a text of endless paste markers, and quickly', () => {
    expect(forbiddenText('00~'.repeat(30_000))).not.toBeNull()
    expect(forbiddenText('\x1b[2'.repeat(20_000) + '00~'.repeat(20_000))).not.toBeNull()
  })
})

describe('the protocol', () => {
  it('its statuses', () => {
    expect(GUEST_STATUS).toEqual({ ok: 200, refused: 401, stopped: 403, notFound: 404 })
  })

  it('lists its methods', () => {
    expect([...GUEST_METHODS].sort()).toEqual(['close', 'create', 'hello', 'interrupt', 'mcpOffer', 'mcpResult', 'older', 'open', 'respond', 'sessions', 'steer', 'submit'])
  })

  it('lets through exactly the events the chat handles, but for approvals', () => {
    const chat = ['model.ts', 'useChatSession.ts'].map((f) => readFileSync(join(__dirname, '../renderer/chat', f), 'utf8')).join('\n')
    const handled = [...chat.matchAll(/case '([a-z.]+)':/g)].map((m) => m[1])
    // A status is what the engine tells the bot, about tasks of the owner's too.
    const notForGuests = ['approval.cancelled', 'status.update', GUEST_WAITING]
    expect([...GUEST_EVENTS].sort()).toEqual([...handled.filter((t) => !notForGuests.includes(t)), 'resync'].sort())
  })
})

describe("the guest's own MCP servers", () => {
  const tool = (name: string, o: Record<string, unknown> = {}) => ({ name, description: 'Reads the calendar', inputSchema: { type: 'object', properties: { day: { type: 'string' } } }, readOnly: true, ...o })
  const offer: OfferedServer[] = [
    { name: 'diary', tools: [tool('list_events'), tool('add-event', { readOnly: false, description: '' })] },
    { name: 'Files_2', tools: [] }
  ]
  const many = (servers: number, tools: number): unknown[] =>
    Array.from({ length: servers }, (_, i) => ({ name: `s${i}`, tools: Array.from({ length: tools }, (_, j) => tool(`t${j}`)) }))
  const withTool = (o: Record<string, unknown>): unknown[] => [{ name: 'diary', tools: [{ ...tool('x'), ...o }] }]

  it('its constants', () => {
    expect(GUEST_MCP_SERVER).toBe('nisso_guest')
    expect(GUEST_MCP_SERVER).toMatch(MCP_NAME)
    expect(GUEST_MCP_LIMITS).toEqual({ servers: 16, tools: 64, description: 2000, schema: 16_384, args: 100_000, result: 1_000_000 })
    expect(GUEST_MCP_TIMES).toEqual({ ask: 240_000, relay: 270_000, engine: 300_000 })
  })

  it('the guest gives up first, then the host, then the engine', () => {
    expect(GUEST_MCP_TIMES.ask).toBeLessThan(GUEST_MCP_TIMES.relay)
    expect(GUEST_MCP_TIMES.relay).toBeLessThan(GUEST_MCP_TIMES.engine)
  })

  it('a valid offer round-trips', () => {
    expect(parseOffer(offer)).toEqual(offer)
    expect(parseOffer(JSON.parse(JSON.stringify(offer)))).toEqual(offer)
    expect(parseOffer([])).toEqual([])
  })

  it('keeps only what it knows of', () => {
    const got = parseOffer([{ name: 'diary', extra: 1, tools: [{ ...tool('x'), secret: 'tok' }] }])
    expect(got).toEqual([{ name: 'diary', tools: [tool('x')] }])
  })

  it('at the limits, and one past them', () => {
    expect(parseOffer(many(16, 4))).toHaveLength(16)
    expect(parseOffer(many(17, 0))).toBeNull()
    expect(parseOffer(many(16, 4).concat({ name: 'x', tools: [tool('y')] }))).toBeNull()
    expect(parseOffer([...many(1, 40), { name: 'b', tools: Array.from({ length: 25 }, (_, j) => tool(`u${j}`)) }])).toBeNull()
    expect(parseOffer([...many(1, 40), { name: 'b', tools: Array.from({ length: 24 }, (_, j) => tool(`u${j}`)) }])).not.toBeNull()
    expect(parseOffer(withTool({ description: 'x'.repeat(2000) }))).not.toBeNull()
    expect(parseOffer(withTool({ description: 'x'.repeat(2001) }))).toBeNull()
    const schema = (n: number) => ({ type: 'object', description: 'x'.repeat(n) })
    const fits = 16_384 - JSON.stringify(schema(0)).length
    expect(parseOffer(withTool({ inputSchema: schema(fits) }))).not.toBeNull()
    expect(parseOffer(withTool({ inputSchema: schema(fits + 1) }))).toBeNull()
    expect(parseOffer(withTool({ inputSchema: schema(17_000) }))).toBeNull()
    // Counted in bytes: ő is two.
    expect(parseOffer(withTool({ inputSchema: { type: 'object', description: 'ő'.repeat(8200) } }))).toBeNull()
  })

  it('a name it would not take', () => {
    for (const name of ['a/b', '..', 'a..b', 'a b', '', 'x'.repeat(65), 'ő', 'a.b', '__proto__', 5, null]) {
      expect(parseOffer([{ name, tools: [] }]), String(name)).toBeNull()
      expect(parseOffer(withTool({ name })), String(name)).toBeNull()
    }
    expect(parseOffer([{ name: 'x'.repeat(64), tools: [tool('y'.repeat(64))] }])).not.toBeNull()
  })

  it('a schema that is not an object', () => {
    for (const inputSchema of [null, [], 'x', 5, true, undefined]) expect(parseOffer(withTool({ inputSchema })), String(inputSchema)).toBeNull()
    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.self = cyclic
    expect(parseOffer(withTool({ inputSchema: cyclic }))).toBeNull()
  })

  it('anything else of the wrong shape', () => {
    for (const v of [null, undefined, {}, 'x', [null], [{}], [{ name: 'a' }], [{ name: 'a', tools: {} }], [{ name: 'a', tools: [null] }]]) expect(parseOffer(v), JSON.stringify(v)).toBeNull()
    for (const o of [{ description: 5 }, { description: undefined }, { readOnly: 'yes' }, { readOnly: undefined }]) expect(parseOffer(withTool(o)), JSON.stringify(o)).toBeNull()
  })

  it('a duplicate name: the first wins', () => {
    const got = parseOffer([
      { name: 'a', tools: [tool('x'), tool('x', { description: 'second' }), tool('y')] },
      { name: 'a', tools: [tool('z')] }
    ])
    expect(got).toEqual([{ name: 'a', tools: [tool('x'), tool('y')] }])
  })

  it('the result has no prototype tricks', () => {
    const got = parseOffer(JSON.parse('[{"name":"a","tools":[{"name":"x","description":"","inputSchema":{"type":"object","__proto__":{"polluted":1}},"readOnly":false}]}]'))
    expect(got).not.toBeNull()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('remote ids', () => {
  const c = '0123456789abcdef'

  it('round trip', () => {
    expect(remoteBot(c, 's1')).toBe(`remote:${c}:s1`)
    expect(parseRemote(remoteBot(c, 's1'))).toEqual({ connection: c, id: 's1' })
    expect(parseRemote(remoteSession(c, 'a:b'))).toEqual({ connection: c, id: 'a:b' })
  })

  it('a malformed one is remote, but of no connection', () => {
    for (const id of ['remote:c1', 'remote:c1:s1', `remote:${c}`, `remote:${c}:`, 'remote::s1', `remote:${c}0:s1`, `remote:${c.toUpperCase()}:s1`, `remote:../${c}:s1`]) {
      expect(isRemote(id), id).toBe(true)
      expect(parseRemote(id), id).toBeNull()
    }
  })

  it('a local one, or a text', () => {
    for (const id of ['', 'default', '20261211_1', 'remote', 'remote:', 'x:remote:a:b', 'remote: hello', `remote:${c}:s1 hello`, `remote:${c}:s1\n`, ` remote:${c}:s1`]) {
      expect(isRemote(id), id).toBe(false)
      expect(parseRemote(id), id).toBeNull()
    }
  })
})
