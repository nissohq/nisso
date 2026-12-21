// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ownerSlug } from '../../shared/fold'
import { AskService, type AskInput } from '../inbox/asks'
import { INBOX_TOOL_NAMES, legacyInboxToolAliases, rateLimitText, RateLimiter, registerInboxTools, type AnswerRecorder, type AskToolsService } from './inbox-tools'

function fakeAsks() {
  return {
    message: vi.fn(async () => ({ messageId: 'm1' })),
    ask: vi.fn(async () => ({ askId: 'ask_1' })),
    getAnswer: vi.fn(() => ({ ask_id: 'ask_1', status: 'waiting' as const, question: 'Q' })),
    pendingAnswers: vi.fn(() => [{ ask_id: 'ask_2', status: 'answered' as const, question: 'Q', answer: 'A' }])
  } satisfies AskToolsService
}

async function connect(asks: AskToolsService, profile = 'seo', limiter = new RateLimiter(10, 3600, () => 1000), recorder?: AnswerRecorder) {
  const server = new McpServer({ name: 'test', version: '1' })
  registerInboxTools(server, asks, profile, limiter, recorder)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  const call = async (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })) as { isError?: boolean; content: { type: string; text: string }[] }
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
    for (let i = 0; i < 6; i++) expect((await call('ask_anna', { question: 'Q', why: 'W' })).isError).toBe(false)
    for (let i = 0; i < 4; i++) expect((await call('ask_owner', { question: 'Q', why: 'W' })).isError).toBe(false)
    const r = await call('ask_anna', { question: 'Q', why: 'W' })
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
    const r = await call('ask_anna', { question: 'Which one?', why: 'W', options: [{ label: 'A' }, { label: 'B' }], recommended: 'B', task_id: 't1' })
    expect(r.isError).toBe(false)
    expect(asks.ask).toHaveBeenCalledWith('seo', { question: 'Which one?', why: 'W', options: [{ label: 'A' }, { label: 'B', recommended: true }], taskId: 't1', board: undefined, multiSelect: undefined, origin: undefined })
    expect(r.json()).toMatchObject({ ask_id: 'ask_1', status: 'waiting' })
    expect(r.json().note).toContain('needs_input')
  })

  it('a question says why: without it, it is refused and keeps its slot', async () => {
    const asks = fakeAsks()
    const { client, call, limiter } = await connect(asks, 'seo', new RateLimiter(1, 3600, () => 1000))
    for (const name of ['ask_owner', 'ask_anna']) {
      const schema = (await client.listTools()).tools.find((t) => t.name === name)?.inputSchema
      expect(schema?.required).toEqual(['question', 'why'])
      expect(schema?.properties?.why).toMatchObject({ description: expect.stringContaining('What is missing and why the answer matters, in one or two sentences the owner understands without opening the task.') })
    }
    for (const why of [undefined, null, '', '  ']) {
      const r = await call('ask_owner', { question: 'Q', why })
      expect(r.isError).toBe(true)
      expect(r.text).toBe('Say in `why` what is missing and why the answer matters, then ask again.')
    }
    expect((await call('ask_owner', { question: 'Q', why: 'x'.repeat(501) })).text).toBe('`why` can be at most 500 characters.')
    expect((await call('ask_owner', { question: 'Q', why: 'I need the password of the shop.' })).text).toContain('vault signal')
    expect(asks.ask).not.toHaveBeenCalled()
    expect(limiter.full('seo')).toBe(false)
    expect((await call('ask_owner', { question: 'Q', why: ` ${'x'.repeat(500)} ` })).isError).toBe(false)
    expect(asks.ask).toHaveBeenCalledWith('seo', expect.objectContaining({ why: 'x'.repeat(500) }))
  })

  it.each(['ask_owner', 'ask_anna'])('%s keeps the conversation that the engine names, if it is of the calling bot', async (name) => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    const origin = async (meta?: Record<string, unknown>) => {
      asks.ask.mockClear()
      expect((await call(name, { question: 'Q', why: 'W', origin: { storedId: 'forged', profile: 'seo' } }, meta)).isError).toBe(false)
      return (asks.ask.mock.calls as unknown as [string, AskInput][])[0][1].origin
    }
    expect(await origin({ 'nisso/session': '20261216_100000_abcdef', 'nisso/profile': 'seo' })).toEqual({ storedId: '20261216_100000_abcdef', profile: 'seo' })
    expect(await origin()).toBeUndefined()
    expect(await origin({ 'nisso/session': 's1', 'nisso/profile': 'nim' })).toBeUndefined()
    expect(await origin({ 'nisso/session': 's1' })).toBeUndefined()
    expect(await origin({ 'nisso/profile': 'seo' })).toBeUndefined()
    expect(await origin({ 'nisso/session': '../s1', 'nisso/profile': 'seo' })).toBeUndefined()
  })

  it('a question that was passed on is not to be blocked for again', async () => {
    const asks = fakeAsks()
    const { client, call } = await connect(asks)
    expect((await client.listTools()).tools.find((t) => t.name === 'ask_owner')?.description).toContain(
      'If a bot asked you about a task that you gave it, give that task_id to pass the question on; the answer goes to the task by itself.'
    )
    asks.ask.mockResolvedValueOnce({ askId: 'ask_1', passedOn: true } as never)
    const r = (await call('ask_owner', { question: 'Q', why: 'W', task_id: 't1' })).json()
    expect(r).toMatchObject({ ask_id: 'ask_1', status: 'waiting' })
    expect(r.note).not.toContain('needs_input')
    expect(r.note).toContain('by itself')
  })

  it('record_owner_answer takes one id and the decision as it is, and no slot', async () => {
    const record = vi.fn<AnswerRecorder['record']>(async () => undefined)
    const { client, call, limiter } = await connect(fakeAsks(), 'nim', new RateLimiter(1, 3600, () => 1000), { record })
    limiter.hit('nim')
    expect((await client.listTools()).tools.find((t) => t.name === 'record_owner_answer')?.description).toBe(
      "Writes down Anna's decision on an open question after they told it to you in this conversation. Never use it for your own decision or a guess."
    )
    for (const args of [{}, { task_id: 't1', ask_id: 'a1' }]) expect((await call('record_owner_answer', { decision: 'Blue', ...args })).text).toBe('Give either task_id or ask_id.')
    expect((await call('record_owner_answer', { task_id: 't1' })).isError).toBe(true)
    expect(record).not.toHaveBeenCalled()
    const decision = 'the "blue" one, for $5 & `now`'
    expect((await call('record_owner_answer', { decision, task_id: 't1', board: 'main' })).json()).toMatchObject({ ok: true })
    expect(record).toHaveBeenCalledExactlyOnceWith('nim', { decision, taskId: 't1', board: 'main', askId: undefined })
    record.mockRejectedValueOnce(new Error('This question is not yours.'))
    expect(await call('record_owner_answer', { decision, ask_id: 'a1' })).toMatchObject({ isError: true, text: 'This question is not yours.' })
  })

  it('a worker that is sent back to its block keeps its slot', async () => {
    const asks = new AskService({
      file: { read: <T,>(fb: T) => fb, write: () => undefined } as never,
      inbox: { items: () => [] } as never,
      kanban: { task: async () => ({ status: 'running', assignee: 'seo' }), boards: async () => ['main'], comment: async () => undefined, ready: async () => undefined },
      questions: { look: async () => ({ giver: true, open: false, withOwner: false }), toOwner: async () => undefined, passedOn: () => undefined }
    })
    const { call, limiter } = await connect(asks, 'seo', new RateLimiter(1, 3600, () => 1000))
    const r = await call('ask_owner', { question: 'Q', why: 'W', task_id: 't1' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('without a signal')
    expect(limiter.full('seo')).toBe(false)
  })

  it('the description of ask_owner says what to do with a task, also when the call is refused', async () => {
    const { client } = await connect(fakeAsks())
    const { tools } = await client.listTools()
    const d = tools.find((t) => t.name === 'ask_owner')!.description!
    expect(d).toContain('block the task with the signal that the reply names')
    expect(d).toContain('If a question about your own task is refused, first fix what the error names and call again.')
    expect(d).toContain('block the task with only the question as the reason, unless you really need a secret: in Hungarian, the question in the first sentence')
    expect(d).toContain('Never write the error, a tool name or an id into it.')
  })

  it('ask_owner refuses a question that is too long for a card, and says where the rest goes', async () => {
    const asks = fakeAsks()
    const { call, limiter } = await connect(asks)
    const r = await call('ask_owner', { question: 'Q'.repeat(401), why: 'W' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('at most 400 characters')
    expect(r.text).toContain('`details`')
    expect(asks.ask).not.toHaveBeenCalled()
    expect(limiter.full('seo')).toBe(false)
    expect((await call('ask_owner', { question: 'Q'.repeat(400), why: 'W' })).isError).toBe(false)
  })

  it.each([
    ['question', { question: 'ask_owner failed twice, so this is the question itself. Go ahead?', why: 'W' }],
    ['question', { question: 'Can the pack of t_252d1797 go out?', why: 'W' }],
    ['why', { question: 'Go ahead?', why: 'The task_id was not found.' }],
    ['options.label', { question: 'Go ahead?', why: 'W', options: [{ label: 'Yes, t_252d1797' }, { label: 'No' }] }],
    ['options.description', { question: 'Go ahead?', why: 'W', options: [{ label: 'Yes', description: '{"type":"ask"}' }, { label: 'No' }] }]
  ])('ask_owner refuses what only the bots read in %s', async (field, args) => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    const r = await call('ask_owner', args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`\`${field}\` is read by Anna on a card`)
    expect(asks.ask).not.toHaveBeenCalled()
  })

  it('ask_owner passes on where the details are, and refuses anything but a path or an address', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    expect((await call('ask_owner', { question: 'Go ahead?', why: 'W', details: '~/Documents/daily/2026-12-19.md' })).isError).toBe(false)
    expect(asks.ask).toHaveBeenLastCalledWith('seo', expect.objectContaining({ details: '~/Documents/daily/2026-12-19.md' }))
    expect((await call('ask_owner', { question: 'Go ahead?', why: 'W', details: 'https://example.com/a' })).isError).toBe(false)
    const r = await call('ask_owner', { question: 'Go ahead?', why: 'W', details: 'see the file' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('one file path')
    expect(asks.ask).toHaveBeenCalledTimes(2)
  })

  it('message_owner refuses ids and tool names, and passes on the board', async () => {
    const asks = fakeAsks()
    const { call } = await connect(asks)
    const r = await call('message_owner', { message: 't_bf99865f is done.' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('`message` is read by Anna on a card')
    expect(asks.message).not.toHaveBeenCalled()
    expect((await call('message_owner', { message: 'Done.', task_id: 't1', board: 'b' })).isError).toBe(false)
    expect(asks.message).toHaveBeenCalledWith('seo', { message: 'Done.', taskId: 't1', board: 'b' })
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
    const r = await call('ask_anna', { question: 'x'.repeat(2001), why: 'W' })
    expect(r.isError).toBe(true)
    expect(r.text).toBe('The question can be at most 2000 characters.')
    expect(asks.ask).not.toHaveBeenCalled()
  })

  it('refuses one option and seven options', async () => {
    const { call } = await connect(fakeAsks())
    const o = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `o${i}` }))
    expect((await call('ask_anna', { question: 'Q', why: 'W', options: o(1) })).text).toBe('Give 2–6 options.')
    expect((await call('ask_anna', { question: 'Q', why: 'W', options: o(7) })).text).toBe('Give 2–6 options.')
    expect((await call('ask_anna', { question: 'Q', why: 'W', options: o(6) })).isError).toBe(false)
  })

  it('refuses a 121-char label', async () => {
    const { call } = await connect(fakeAsks())
    const r = await call('ask_anna', { question: 'Q', why: 'W', options: [{ label: 'a'.repeat(121) }, { label: 'b' }] })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('at most 120 characters')
  })

  it('refuses multi_select without options and an unknown recommended', async () => {
    const { call } = await connect(fakeAsks())
    expect((await call('ask_anna', { question: 'Q', why: 'W', multi_select: true })).text).toBe('multi_select can only be used with options.')
    expect((await call('ask_anna', { question: 'Q', why: 'W', options: [{ label: 'A' }, { label: 'B' }], recommended: 'C' })).text).toBe('recommended must be the label of an option.')
  })

  it('refuses a password request and points to the vault', async () => {
    const asks = fakeAsks()
    const { call, limiter } = await connect(asks)
    const hit = vi.spyOn(limiter, 'hit')
    const r = await call('ask_anna', { question: 'What is the password of the invoicing site?', why: 'W' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('vault signal')
    expect(asks.ask).not.toHaveBeenCalled()
    expect(hit).not.toHaveBeenCalled()
    const o = await call('ask_anna', { question: 'Q', why: 'W', options: [{ label: 'A' }, { label: 'Enter the API key' }] })
    expect(o.text).toContain('vault signal')
  })

  it('parallel calls cannot slip past the limit, and a failing call frees its slot', async () => {
    const asks = fakeAsks()
    asks.ask.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 5)); return { askId: 'x' } })
    const { call } = await connect(asks)
    const rs = await Promise.all(Array.from({ length: 11 }, () => call('ask_anna', { question: 'Q', why: 'W' })))
    expect(rs.filter((r) => !r.isError)).toHaveLength(10)
    expect(rs.filter((r) => r.text === rateLimitText())).toHaveLength(1)
    const failing = fakeAsks()
    failing.ask.mockRejectedValue(new Error('boom'))
    const f = await connect(failing, 'nim', new RateLimiter(1, 3600, () => 1000))
    expect((await f.call('ask_anna', { question: 'Q', why: 'W' })).isError).toBe(true)
    expect((await f.call('ask_anna', { question: 'Q', why: 'W' })).text).not.toBe(rateLimitText())
  })

  it('the 11th call within an hour is refused with the exact text', async () => {
    let t = 1000
    const asks = fakeAsks()
    const { call } = await connect(asks, 'seo', new RateLimiter(10, 3600, () => t))
    for (let i = 0; i < 10; i++) {
      expect((await call(i % 2 ? 'ask_anna' : 'message_anna', i % 2 ? { question: 'Q', why: 'W' } : { message: 'M' })).isError).toBe(false)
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
    expect((await call('ask_anna', { question: 'Q', why: 'W', task_id: 't9' })).text).toBe('No such task: t9.')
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
