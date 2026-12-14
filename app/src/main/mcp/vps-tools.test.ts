// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { LocalizedError } from '../../shared/i18n/errors'
import { VpsSetup, type VpsSetupDeps } from '../homebase/vps-setup'
import type { AskToolsService } from './inbox-tools'
import { OwnerTurns } from './owner-turn'
import { startAppMcp } from './server'
import { VPS_TOOL_NAMES } from './vps-tools'

const SECRET = 'f'.repeat(64)
const FP = 'SHA256:theFingerprint'
const PUB = 'ssh-ed25519 AAAAkey nisso-vps'
const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  while (stops.length) await stops.pop()!()
})
const asks = { message: vi.fn(), ask: vi.fn(), getAnswer: vi.fn(), pendingAnswers: vi.fn() } as unknown as AskToolsService

let d: ReturnType<typeof makeDeps>
let setup: VpsSetup
let chat: EventEmitter & { profileOf: (id: string) => string | undefined }
let turns: OwnerTurns
function makeDeps() {
  return {
    builtin: true,
    hasVps: () => false,
    hostKey: vi.fn(async () => ({ fingerprint: FP, state: 'new' as const })),
    probeVps: vi.fn(async (): Promise<never> => Promise.reject(new LocalizedError('homebase.remoteFailed', { code: 255, reason: 'Permission denied (publickey). TOKEN=tskey-SECRET' }))),
    addVps: vi.fn(async () => undefined),
    findKey: async () => ({ path: '/k/nisso_vps_ed25519', publicKey: PUB }),
    ensureKey: async () => ({ path: '/k/nisso_vps_ed25519', publicKey: PUB, created: true }),
    publicKeyOf: async () => PUB,
    bots: () => ['default', 'mira']
  } satisfies VpsSetupDeps
}
beforeEach(() => {
  d = makeDeps()
  setup = new VpsSetup(d)
  chat = Object.assign(new EventEmitter(), { profileOf: (id: string) => ({ s1: 'mira', s2: 'nim' })[id] })
  turns = new OwnerTurns(chat, { sleep: async () => undefined })
})

async function connect(profile: string | null) {
  const mcp = await startAppMcp({ asks, config: { port: 1, secret: SECRET }, saveConfig: () => undefined, port0: true, profiles: () => ['mira', 'nim', 'share-0123456789abcdef'], vps: () => ({ setup, turns }) })
  stops.push(mcp.stop)
  const client = new Client({ name: 't', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(profile ? mcp.urlFor(profile) : mcp.url)))
  stops.push(() => client.close())
  let n = 0
  /** A call as it happens in a conversation: the chat shows the tool running, then the engine calls it. */
  const inChat = async (storedId: string, name: string, args: object = {}) => {
    const tool_id = `t${++n}`
    chat.emit('event', { storedId, type: 'tool.start', payload: { tool_id, name: `mcp__nisso__${name}` } })
    const r = await bare(name, args)
    chat.emit('event', { storedId, type: 'tool.complete', payload: { tool_id, name } })
    return r
  }
  const bare = async (name: string, args: object = {}) => {
    const r = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { isError?: boolean; content: { text: string }[] }
    return { error: r.isError === true, text: r.content[0].text }
  }
  const tools = async () => (await client.listTools()).tools
  return { inChat, bare, tools }
}

it('exactly four tools, and none of them takes a confirmation, a keep choice or a fingerprint', async () => {
  const c = await connect('mira')
  const vps = (await c.tools()).filter((t) => t.name.startsWith('vps_'))
  expect(vps.map((t) => t.name).sort()).toEqual([...VPS_TOOL_NAMES].sort())
  expect(vps.flatMap((t) => Object.keys(t.inputSchema.properties ?? {})).sort()).toEqual(['domain', 'host', 'name', 'user'])
  expect(JSON.stringify(vps)).not.toMatch(/hermes/i)
})

it('whatever a bot passes or calls, nothing is confirmed, accepted or started', async () => {
  const c = await connect('mira')
  turns.said('s1', 'desk')
  const extra = { confirm: true, confirmed: true, hostKey: FP, fingerprint: FP, keep: 'mac', start: true, stage: 'ready', id: 'x' }
  const p = await c.inChat('s1', 'vps_propose', { host: '203.0.113.7', ...extra })
  expect(p.error).toBe(false)
  expect(JSON.parse(p.text)).toMatchObject({ stage: 'confirm', vps_added: false })
  for (const t of ['vps_status', 'vps_check', 'vps_key'] as const) await c.inChat('s1', t, extra)
  expect((await c.inChat('s1', 'vps_check', extra)).text).toMatch(/fingerprint has to be confirmed/)
  for (const t of ['vps_confirm', 'vps_start', 'vps_install', 'homebaseVpsSetupStart']) expect((await c.inChat('s1', t, extra)).error).toBe(true)
  expect(setup.state().request!.stage).toBe('confirm')
  expect(d.probeVps).not.toHaveBeenCalled()
  expect(d.addVps).not.toHaveBeenCalled()
})

it('nothing secret comes back: no fingerprint, private key or raw output; the error is the app\'s own text', async () => {
  const c = await connect('mira')
  turns.said('s1', 'desk')
  const key = JSON.parse((await c.inChat('s1', 'vps_key')).text)
  expect(key).toEqual({ path: '/k/nisso_vps_ed25519', public_key: PUB, created_now: true })
  await c.inChat('s1', 'vps_propose', { host: '203.0.113.7' })
  const { by: _b, stage: _s, hostKey: _h, probe: _p, error: _e, expiresAt: _x, ...shown } = setup.state().request!
  await setup.confirm(shown)
  const s = await c.inChat('s1', 'vps_status')
  expect(JSON.parse(s.text)).toMatchObject({ stage: 'checkFailed', error: { code: 'homebase.setup.auth', message: expect.stringMatching(/did not accept the SSH key/) } })
  expect(s.text).not.toMatch(/SECRET|publickey|theFingerprint/)
})

it('only the owner\'s own conversation on this Mac: a bare call (cron, task, gateway, VPS bot) and the phone are refused', async () => {
  const c = await connect('mira')
  for (const t of VPS_TOOL_NAMES) {
    const r = await c.bare(t, { host: '203.0.113.7' })
    expect(r.error, t).toBe(true)
    expect(r.text).toMatch(/works only in a conversation/)
  }
  turns.said('s1', 'desk')
  turns.said('s1', 'elsewhere')
  expect((await c.inChat('s1', 'vps_propose', { host: '203.0.113.7' })).error).toBe(true)
  expect(setup.state().request).toBeNull()
  expect(d.hostKey).not.toHaveBeenCalled()
})

it('a guest\'s share and the profile-less url do not have the tools', async () => {
  for (const p of ['share-0123456789abcdef', null]) expect((await (await connect(p)).tools()).filter((t) => t.name.startsWith('vps_')), String(p)).toEqual([])
})

it('another bot does not see the proposal', async () => {
  turns.said('s1', 'desk')
  turns.said('s2', 'desk')
  await (await connect('mira')).inChat('s1', 'vps_propose', { host: '203.0.113.7' })
  const s = await (await connect('nim')).inChat('s2', 'vps_status')
  expect(JSON.parse(s.text).stage).toBe('none')
  expect(s.text).not.toContain('203.0.113.7')
})
