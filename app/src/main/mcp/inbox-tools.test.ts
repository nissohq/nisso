// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ownerSlug } from '../../shared/fold'
import { INBOX_TOOL_NAMES, legacyInboxToolAliases, rateLimitText, RateLimiter, registerInboxTools, type AskToolsService } from './inbox-tools'

function fakeAsks() {
  return {
    message: vi.fn(async () => ({ messageId: 'm1' })),
    ask: vi.fn(async () => ({ askId: 'ask_1' })),
    getAnswer: vi.fn(() => ({ ask_id: 'ask_1', status: 'waiting' as const, question: 'Q' })),
    pendingAnswers: vi.fn(() => [{ ask_id: 'ask_2', status: 'answered' as const, question: 'Q', answer: 'A' }])
  } satisfies AskToolsService
}

async function connect(asks: AskToolsService, profile = 'seo', limiter = new RateLimiter(10, 3600, () => 1000)) {
  const server = new McpServer({ name: 'test', version: '1' })
  registerInboxTools(server, asks, profile, limiter)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] }
    return { isError: r.isError === true, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) }
  }
  return { client, call, limiter }
}

const owner = vi.hoisted(() => ({ name: 'Anna' }))
vi.mock('../prefs', () => ({ currentOwnerName: () => owner.name, currentLanguage: () => 'hu', currentToolAliasSlug: () => 'anna' }))

describe('inbox MCP tools', () => {
  it('registers new and legacy names', async () => {
    const { client } = await connect(fakeAsks())
    const tools = (await client.listTools()).tools
    const legacy = Object.values(legacyInboxToolAliases())
    expect(tools.map((t) => t.name)).toEqual(['message_owner', 'message_anna', 'ask_owner', 'ask_anna', 'get_owner_answer', 'get_anna_answer'])
    expect(INBOX_TOOL_NAMES).toEqual(['message_owner', 'ask_owner', 'get_owner_answer'])
    expect(legacyInboxToolAliases()).toEqual({ message_owner: 'message_anna', ask_owner: 'ask_anna', get_owner_answer: 'get_anna_answer' })
    for (const n of legacy) expect(tools.find((t) => t.name === n)?.description).toMatch(/^Deprecated alias of /)
    expect(tools.find((t) => t.name === 'ask_anna')?.description).toBe(`Deprecated alias of ask_owner. ${tools.find((t) => t.name === 'ask_owner')?.description}`)
    expect(tools.find((t) => t.name === 'ask_owner')?.description).toContain('Asks Anna a question')
  })
  it('no owner name is hard-coded in the tool texts: they differ between owners only by the configured name', async () => {
    const texts = async (name: string) => {
      owner.name = name
      try {
        const { client } = await connect(fakeAsks())
        return (await client.listTools()).tools.filter((t) => !t.name.endsWith('_anna') && !t.name.includes('_anna_')).map((t) => `${t.name}: ${t.description}`.split(name).join('<owner>'))
      } finally {
        owner.name = 'Anna'
      }
    }
    const a = await texts('Anna')
    expect(a.join('\n')).toContain('Asks <owner> a question')
    expect(await texts('Zoltán')).toEqual(a)
    expect(a.join('\n')).not.toMatch(/Zoltán|Alex/)
  })
  it('legacy alias names come from the frozen slug; none for an empty or neutral one; the slug folds the name', () => {
    expect(legacyInboxToolAliases('smith_anna_maria')).toEqual({ message_owner: 'message_smith_anna_maria', ask_owner: 'ask_smith_anna_maria', get_owner_answer: 'get_smith_anna_maria_answer' })
    expect(legacyInboxToolAliases('')).toEqual({})
    expect(legacyInboxToolAliases('owner')).toEqual({})
    expect(ownerSlug('Kovács Anna Mária')).toBe('kovacs_anna_maria')
    expect(ownerSlug('  Zoë ')).toBe('zoe')
    expect(ownerSlug('—')).toBe('')
  })
  it('old and new tool names share one rate limit', async () => {
    const { call } = await connect(fakeAsks())
    for (let i = 0; i < 6; i++) expect((await call('ask_anna', { question: 'Q' })).isError).toBe(false)
    for (let i = 0; i < 4; i++) expect((await call('ask_owner', { question: 'Q' })).isError).toBe(false)
    const r = await call('ask_anna', { question: 'Q' })
    expect(r.isError).toBe(true)
    expect(r.text).toBe(rateLimitText())
    expect(rateLimitText()).toContain('10 messages to Anna')
  })
  it('new names work like the old ones', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    expect((await call('message_owner', { message: 'Done' })).json()).toEqual({ ok: true })
    expect((await call('get_owner_answer')).json().answers).toHaveLength(1)
    expect((await call('get_anna_answer')).json().answers).toHaveLength(1)
  })
  it('the ask alias passes profile and mapped input', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    const r = await call('ask_anna', { question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }], recommended: 'B', task_id: 't1' })
    expect(r.isError).toBe(false)
    expect(asks.ask).toHaveBeenCalledWith('seo', { question: 'Which one?', options: [{ label: 'A' }, { label: 'B', recommended: true }], taskId: 't1', board: undefined, multiSelect: undefined })
    expect(r.json()).toMatchObject({ ask_id: 'ask_1', status: 'waiting' })
    expect(r.json().note).toContain('needs_input')
  })

  it('the message alias returns ok and validates', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    expect((await call('message_anna', { message: 'Done' })).json()).toEqual({ ok: true })
    expect((await call('message_anna', { message: '  ' })).text).toBe('The message cannot be empty.')
    expect((await call('message_anna', { message: 'x'.repeat(2001) })).text).toBe('The message can be at most 2000 characters.')
  })

  it('refuses 2001 chars', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    const r = await call('ask_anna', { question: 'x'.repeat(2001) })
    expect(r.isError).toBe(true)
    expect(r.text).toBe('The question can be at most 2000 characters.')
    expect(asks.ask).not.toHaveBeenCalled()
  })

  it('refuses one option and seven options', async () => {
    const { call } = await connect(fakeAsks())
    const o = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `o${i}` }))
    expect((await call('ask_anna', { question: 'Q', options: o(1) })).text).toBe('Give 2–6 options.')
    expect((await call('ask_anna', { question: 'Q', options: o(7) })).text).toBe('Give 2–6 options.')
    expect((await call('ask_anna', { question: 'Q', options: o(6) })).isError).toBe(false)
  })

  it('refuses a 121-char label', async () => {
    const { call } = await connect(fakeAsks())
    const r = await call('ask_anna', { question: 'Q', options: [{ label: 'a'.repeat(121) }, { label: 'b' }] })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('at most 120 characters')
  })

  it('refuses multi_select without options and an unknown recommended', async () => {
    const { call } = await connect(fakeAsks())
    expect((await call('ask_anna', { question: 'Q', multi_select: true })).text).toBe('multi_select can only be used with options.')
    expect((await call('ask_anna', { question: 'Q', options: [{ label: 'A' }, { label: 'B' }], recommended: 'C' })).text).toBe('recommended must be the label of an option.')
  })

  it('refuses a password request and points to the vault', async () => {
    const asks = fakeAsks()
    const { call, limiter } = await connect(asks)
    const hit = vi.spyOn(limiter, 'hit')
    const r = await call('ask_anna', { question: 'What is the password of the invoicing site?' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('vault signal')
    expect(asks.ask).not.toHaveBeenCalled()
    expect(hit).not.toHaveBeenCalled()
    const o = await call('ask_anna', { question: 'Q', options: [{ label: 'A' }, { label: 'Enter the API key' }] })
    expect(o.text).toContain('vault signal')
  })

  it('parallel calls cannot slip past the limit, and a failing call frees its slot', async () => {
    const asks = fakeAsks()
    asks.ask.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 5)); return { askId: 'x' } })
    const { call } = await connect(asks)
    const rs = await Promise.all(Array.from({ length: 11 }, () => call('ask_anna', { question: 'Q' })))
    expect(rs.filter((r) => !r.isError)).toHaveLength(10)
    expect(rs.filter((r) => r.text === rateLimitText())).toHaveLength(1)
    const failing = fakeAsks()
    failing.ask.mockRejectedValue(new Error('boom'))
    const f = await connect(failing, 'nim', new RateLimiter(1, 3600, () => 1000))
    expect((await f.call('ask_anna', { question: 'Q' })).isError).toBe(true)
    expect((await f.call('ask_anna', { question: 'Q' })).text).not.toBe(rateLimitText())
  })

  it('the 11th call within an hour is refused with the exact text', async () => {
    let t = 1000
    const asks = fakeAsks()
    const { call } = await connect(asks, 'seo', new RateLimiter(10, 3600, () => t))
    for (let i = 0; i < 10; i++) {
      expect((await call(i % 2 ? 'ask_anna' : 'message_anna', i % 2 ? { question: 'Q' } : { message: 'M' })).isError).toBe(false)
    }
    const r = await call('message_anna', { message: 'M' })
    expect(r.isError).toBe(true)
    expect(r.text).toBe(rateLimitText())
    expect(asks.message).toHaveBeenCalledTimes(5)
    t += 3601
    expect((await call('message_anna', { message: 'M' })).isError).toBe(false)
  })

  it('profiles have separate limits', async () => {
    const limiter = new RateLimiter(1, 3600, () => 1000)
    const a = await connect(fakeAsks(), 'seo', limiter)
    const b = await connect(fakeAsks(), 'nim', limiter)
    expect((await a.call('message_anna', { message: 'M' })).isError).toBe(false)
    expect((await a.call('message_anna', { message: 'M' })).text).toBe(rateLimitText())
    expect((await b.call('message_anna', { message: 'M' })).isError).toBe(false)
  })

  it('a refused (invalid) call does not count, nor does a failing service call', async () => {
    const asks = fakeAsks()
    const limiter = new RateLimiter(1, 3600, () => 1000)
    const { call } = await connect(asks, 'seo', limiter)
    await call('message_anna', { message: '' })
    asks.ask.mockRejectedValueOnce(new Error('No such task: t9.'))
    expect((await call('ask_anna', { question: 'Q', task_id: 't9' })).text).toBe('No such task: t9.')
    expect(limiter.full('seo')).toBe(false)
    expect((await call('message_anna', { message: 'M' })).isError).toBe(false)
  })

  it('the answer alias without id returns pending answers, with id one answer', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    expect((await call('get_anna_answer')).json()).toEqual({ answers: [{ ask_id: 'ask_2', status: 'answered', question: 'Q', answer: 'A' }] })
    expect((await call('get_anna_answer', { ask_id: 'ask_1' })).json().ask_id).toBe('ask_1')
    expect(asks.getAnswer).toHaveBeenCalledWith('seo', 'ask_1')
  })
})
