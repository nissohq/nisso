// @vitest-environment node
import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAppMcp } from './server'
import { INBOX_TOOL_NAMES, legacyInboxToolAliases, type AskToolsService } from './inbox-tools'

const SECRET = 'f'.repeat(64)
// The legacy aliases of this install (frozen slug or the install's pin).
const ALIAS = legacyInboxToolAliases()
/** The inbox tools the profile-less url serves: the three tools and their legacy aliases. */
const LEGACY_TOOL_NAMES = [...INBOX_TOOL_NAMES, ...Object.values(ALIAS)]
const fakeAsks = () => ({
  message: vi.fn(async () => ({ messageId: 'm1' })),
  ask: vi.fn(async () => ({ askId: 'ask_1' })),
  getAnswer: vi.fn(),
  pendingAnswers: vi.fn()
})

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  while (stops.length) await stops.pop()!()
  vi.restoreAllMocks()
})

async function start(over: Partial<Parameters<typeof startAppMcp>[0]> = {}) {
  const saveConfig = vi.fn()
  const mcp = await startAppMcp({ asks: fakeAsks() as unknown as AskToolsService, config: { port: 9131, secret: SECRET }, saveConfig, port0: true, ...over })
  stops.push(mcp.stop)
  return { mcp, saveConfig }
}

async function connect(url: string) {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  stops.push(() => client.close())
  return client
}

function request(method: string, url: string, extra: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end(method === 'POST' ? '{}' : undefined)
  })
}

describe('app MCP server', () => {
  it('serves the inbox tools over Streamable HTTP on 127.0.0.1 at /mcp/<secret>', async () => {
    const asks = fakeAsks()
    const { mcp, saveConfig } = await start({ asks: asks as unknown as AskToolsService })
    expect(mcp.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${SECRET}$`))
    expect(saveConfig).not.toHaveBeenCalled()
    const client = await connect(mcp.url)
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...LEGACY_TOOL_NAMES].sort())
    const r = (await client.callTool({ name: 'message_owner', arguments: { message: 'Done' } })) as { isError?: boolean }
    expect(r.isError).toBeFalsy()
    expect(asks.message).toHaveBeenCalledWith('unknown', { message: 'Done', taskId: undefined })
    // A second, independent client works too (stateless).
    const again = await connect(mcp.url)
    expect((await again.listTools()).tools).toHaveLength(LEGACY_TOOL_NAMES.length)
  })

  it('answers 404 to every other path and 405 to other methods on the secret path', async () => {
    const { mcp } = await start()
    const base = new URL(mcp.url).origin
    expect(await request('POST', `${base}/mcp/${'0'.repeat(64)}`)).toBe(404)
    expect(await request('POST', `${base}/mcp`)).toBe(404)
    expect(await request('POST', `${base}/mcp/${SECRET}/x`)).toBe(404)
    expect(await request('GET', `${base}/`)).toBe(404)
    expect(await request('PUT', mcp.url)).toBe(405)
    expect(await request('PATCH', mcp.url)).toBe(405)
  })

  it('rejects any request with an Origin header (403) and non-POST on the secret path (405)', async () => {
    const { mcp } = await start()
    expect(await request('POST', mcp.url, { origin: 'http://evil.example' })).toBe(403)
    expect(await request('GET', mcp.url, { origin: 'http://localhost' })).toBe(403)
    expect(await request('GET', mcp.url)).toBe(405)
    expect(await request('DELETE', mcp.url)).toBe(405)
    const client = await connect(mcp.url)
    expect((await client.listTools()).tools).toHaveLength(LEGACY_TOOL_NAMES.length)
  })

  it('picks another port and saves it when the stored port is busy', async () => {
    const blocker = http.createServer()
    const blocked = await new Promise<boolean>((resolve, reject) => {
      blocker.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)))
      blocker.listen(9131, '127.0.0.1', () => resolve(true))
    })
    if (blocked) stops.push(() => new Promise((r) => blocker.close(() => r())))
    const { mcp, saveConfig } = await start({ port0: false })
    const port = Number(new URL(mcp.url).port)
    expect(port).not.toBe(9131)
    expect(saveConfig).toHaveBeenCalledWith({ port, secret: SECRET })
    const client = await connect(mcp.url)
    expect((await client.listTools()).tools).toHaveLength(LEGACY_TOOL_NAMES.length)
  })

  it('keeps a free stored port and does not save', async () => {
    const probe = http.createServer()
    const free = await new Promise<number>((r) => probe.listen(0, '127.0.0.1', () => r((probe.address() as { port: number }).port)))
    await new Promise((r) => probe.close(r))
    const { mcp, saveConfig } = await start({ port0: false, config: { port: free, secret: SECRET } })
    expect(Number(new URL(mcp.url).port)).toBe(free)
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('never logs the secret', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
    const { mcp } = await start()
    const client = await connect(mcp.url)
    await client.callTool({ name: 'message_owner', arguments: { message: 'Done' } })
    await request('POST', `${new URL(mcp.url).origin}/mcp/wrong`)
    await request('GET', mcp.url)
    await request('DELETE', mcp.url)
    await mcp.stop()
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '))
    expect(logged.some((l) => l.includes('App MCP'))).toBe(true)
    expect(logged.join('\n')).not.toContain(SECRET)
  })

  describe('inbox tools and profile paths', () => {
    const asText = (r: unknown) => (r as { content: { text: string }[] }).content[0].text

    it('the old path still serves the inbox tools as profile unknown', async () => {
      const asks = fakeAsks()
      const { mcp } = await start({ asks: asks as unknown as AskToolsService })
      const client = await connect(mcp.url)
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).toEqual(expect.arrayContaining([...INBOX_TOOL_NAMES, ALIAS.message_owner!, ALIAS.ask_owner!, ALIAS.get_owner_answer!]))
      await client.callTool({ name: ALIAS.message_owner!, arguments: { message: 'Done' } })
      expect(asks.message).toHaveBeenCalledWith('unknown', { message: 'Done', taskId: undefined })
    })

    it('the profile path passes the profile and urlFor builds it', async () => {
      const asks = fakeAsks()
      const { mcp } = await start({ asks: asks as unknown as AskToolsService, profiles: () => ['default', 'seo'] })
      expect(mcp.urlFor('seo')).toBe(`${mcp.url}/seo`)
      expect(mcp.urlFor('a b')).toBe(mcp.url)
      expect(mcp.urlFor('unknown')).toBe(mcp.url)
      const client = await connect(mcp.urlFor('seo'))
      await client.callTool({ name: ALIAS.ask_owner!, arguments: { question: 'Which one?', why: 'W' } })
      expect(asks.ask).toHaveBeenCalledWith('seo', expect.objectContaining({ question: 'Which one?' }))
    })

    it('an unknown profile, extra segment, dot-dot, encoded slash or wrong secret gets 404', async () => {
      const { mcp } = await start({ asks: fakeAsks() as unknown as AskToolsService, profiles: () => ['default', 'seo'] })
      const base = new URL(mcp.url).origin
      for (const p of [`${SECRET}/ghost`, `${SECRET}/seo/x`, `${SECRET}/..`, `${SECRET}/se%2Fo`, `${'0'.repeat(64)}/seo`]) {
        expect(await request('POST', `${base}/mcp/${p}`)).toBe(404)
      }
      expect(await request('POST', `${base}/mcp/${SECRET}/seo`)).not.toBe(404)
    })

    it('the limit is shared across requests', async () => {
      const asks = fakeAsks()
      const { mcp } = await start({ asks: asks as unknown as AskToolsService, profiles: () => ['seo'] })
      const url = mcp.urlFor('seo')
      for (let i = 0; i < 10; i++) {
        const c = await connect(url)
        expect(((await c.callTool({ name: ALIAS.message_owner!, arguments: { message: 'M' } })) as { isError?: boolean }).isError).toBeFalsy()
      }
      const last = await (await connect(url)).callTool({ name: ALIAS.message_owner!, arguments: { message: 'M' } })
      expect((last as { isError?: boolean }).isError).toBe(true)
      expect(asText(last)).toContain('10 messages')
      expect(asks.message).toHaveBeenCalledTimes(10)
    })
  })
})

describe('record_owner_answer', () => {
  it('is for the owner\'s own bots: not for a guest\'s, nor for a url without a name', async () => {
    const share = 'share-0123456789abcdef'
    const { mcp } = await start({ profiles: () => ['nim', share], talks: { record: vi.fn(async () => undefined) } })
    const names = async (url: string) => (await (await connect(url)).listTools()).tools.map((t) => t.name)
    expect(await names(mcp.urlFor('nim'))).toContain('record_owner_answer')
    for (const url of [mcp.urlFor(share), mcp.url]) {
      expect(await names(url)).toContain('ask_owner')
      expect(await names(url)).not.toContain('record_owner_answer')
    }
  })
})

describe('doc tools per bot', () => {
  it('registers doc_write / doc_append only for bots whose doc tools are on', async () => {
    const service = { botWrite: vi.fn(), botAppend: vi.fn() }
    const { mcp } = await start({ profiles: () => ['nim', 'mira'], docs: { service, home: '/h', enabled: (p) => p !== 'mira' } })
    const on = (await (await connect(mcp.urlFor('nim'))).listTools()).tools.map((t) => t.name)
    const off = (await (await connect(mcp.urlFor('mira'))).listTools()).tools.map((t) => t.name)
    expect(on).toEqual(expect.arrayContaining(['doc_write', 'doc_append']))
    expect(off).not.toContain('doc_write')
    expect(off).not.toContain('doc_append')
  })
})
