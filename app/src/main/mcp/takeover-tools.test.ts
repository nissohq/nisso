// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAppMcp } from './server'
import { TAKEOVER_TOOL_NAMES, type TakeoverToolsService } from './takeover-tools'
import type { AskToolsService } from './inbox-tools'

const SECRET = 'e'.repeat(64)
const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  while (stops.length) await stops.pop()!()
})

/** The app always serves the inbox tools, so even the legacy url lists some tools. */
const asks = { message: vi.fn(), ask: vi.fn(), getAnswer: vi.fn(), pendingAnswers: vi.fn() } as unknown as AskToolsService

async function setup() {
  const svc: TakeoverToolsService = {
    request: vi.fn(async (profile, input) => ({ id: 'tk_1', profile, kind: input.kind, instruction: input.instruction, createdAt: 0, expiresAt: 1_800_000, status: 'pending' as const })),
    status: vi.fn((profile, id) => ({ request_id: id ?? 'tk_1', status: 'pending' as const, kind: 'sign_in' as const, instruction: 'x', created_at: '', expires_at: '', note: profile }))
  }
  const mcp = await startAppMcp({ asks, config: { port: 1, secret: SECRET }, saveConfig: () => undefined, port0: true, profiles: () => ['sage', 'mira'], takeover: () => svc })
  stops.push(mcp.stop)
  const connect = async (url: string) => {
    const client = new Client({ name: 't', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    stops.push(() => client.close())
    return client
  }
  return { svc, mcp, connect }
}

it('request_takeover and takeover_status are on every profile url, bound to that profile', async () => {
  const { svc, mcp, connect } = await setup()
  const c = await connect(mcp.urlFor('mira'))
  const names = (await c.listTools()).tools.map((t) => t.name)
  for (const n of TAKEOVER_TOOL_NAMES) expect(names).toContain(n)
  const r = (await c.callTool({ name: 'request_takeover', arguments: { instruction: ' Sign in. ', kind: 'sign_in', site: 'x.test', profile: 'sage' } })) as any
  expect(JSON.parse(r.content[0].text)).toEqual({ request_id: 'tk_1', status: 'pending', expires_at: new Date(1_800_000).toISOString() })
  expect(svc.request).toHaveBeenCalledWith('mira', { instruction: 'Sign in.', kind: 'sign_in', site: 'x.test' })
  const s = (await c.callTool({ name: 'takeover_status', arguments: {} })) as any
  expect(JSON.parse(s.content[0].text).note).toBe('mira')
})

it('validation: empty or long instruction, unknown kind', async () => {
  const { svc, mcp, connect } = await setup()
  const c = await connect(mcp.urlFor('sage'))
  const call = async (args: Record<string, unknown>) => (await c.callTool({ name: 'request_takeover', arguments: args })) as any
  expect((await call({ instruction: '  ', kind: 'sign_in' })).content[0].text).toBe('The instruction (instruction) must not be empty.')
  expect((await call({ instruction: 'x'.repeat(301), kind: 'sign_in' })).content[0].text).toBe('The instruction can be at most 300 characters.')
  expect((await call({ instruction: 'x', kind: 'approval' })).isError).toBe(true)
  expect(svc.request).not.toHaveBeenCalled()
})

it('the legacy profile-less url has no takeover tools', async () => {
  const { mcp, connect } = await setup()
  const c = await connect(mcp.url)
  const names = (await c.listTools()).tools.map((t) => t.name)
  expect(names).not.toContain('request_takeover')
})
