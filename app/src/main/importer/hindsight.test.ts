// @vitest-environment node
import fs from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportSource } from '../../shared/importer'
import { decodeError } from '../../shared/i18n/errors'
import { isolateHome } from '../engine/fixtures'
import { countHindsight, sourceBanks, sourceClient } from './hindsight'

const URL_ = 'http://127.0.0.1:8888'
const ALL = ['default', 'dev', 'ops']
const servers: Server[] = []
let source: ImportSource

beforeEach(() => {
  source = { kind: 'hermes', path: join(isolateHome(), '.hermes') }
})
afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())))

async function listen(s: Server): Promise<string> {
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
/** A server whose banks hold this many world facts (and one experience, and observations). Others are a 404. */
async function serve(banks: Record<string, number>): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = []
  const url = await listen(createServer((req, res) => {
    const bank = String(req.url).split('/')[4]
    asked.push(bank)
    res.writeHead(bank in banks ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ total_nodes: 999, nodes_by_fact_type: { world: banks[bank], experience: 1, observation: 88 } }))
  }))
  return { url, asked }
}
function configure(config: unknown, agent = 'default'): void {
  const dir = join(source.path, ...(agent === 'default' ? [] : ['profiles', agent]), 'hindsight')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config))
}

describe('sourceBanks', () => {
  it.each([
    [{ bank_id: 'a', bankId: 'b' }, 'a'],
    [{ bankId: 'b', banks: { hermes: { bankId: 'c' } } }, 'b'],
    [{ banks: { hermes: { bankId: 'c' } } }, 'c'],
    [{}, 'hermes'],
    [{ bank_id: '', shared_bank_id: '' }, 'hermes'],
    [{ bank_id: 7, banks: [], shared_bank_id: 7 }, 'hermes']
  ])('the bank of %j is %s', async (config, bankId) => {
    configure({ api_url: `${URL_}/`, ...config })
    expect(await sourceBanks(source, ['default'])).toEqual([{ apiUrl: URL_, bankId, elsewhere: false, agents: [{ id: 'default', use: 'own' }] }])
  })

  it('a file with a byte order mark is read, and a missing or empty address is the standard one', async () => {
    configure('\ufeff{"bank_id": "a", "api_url": ""}')
    expect(await sourceBanks(source, ['default'])).toMatchObject([{ apiUrl: URL_, bankId: 'a', elsewhere: false }])
  })

  it('each bank comes once, with the agents that use it and how; the first one is to get it', async () => {
    configure({ api_url: URL_, bank_id: 'main', shared_bank_id: 'team' })
    configure({ api_url: 'http://localhost:8888', bank_id: 'dev', shared_bank_id: 'team' }, 'dev')
    expect(await sourceBanks(source, ALL)).toEqual([
      { apiUrl: URL_, bankId: 'main', elsewhere: false, agents: [{ id: 'default', use: 'own' }, { id: 'ops', use: 'inherited' }] },
      { apiUrl: URL_, bankId: 'team', elsewhere: false, agents: [{ id: 'default', use: 'shared' }, { id: 'dev', use: 'shared' }, { id: 'ops', use: 'shared' }] },
      { apiUrl: 'http://localhost:8888', bankId: 'dev', elsewhere: false, agents: [{ id: 'dev', use: 'own' }] }
    ])
    // Without the main agent among the chosen ones, the first that uses it.
    expect((await sourceBanks(source, ['dev', 'ops'])).map((b) => [b.bankId, b.agents[0].id])).toEqual([['dev', 'dev'], ['team', 'dev'], ['main', 'ops']])
  })

  it("an agent's own bank goes to that agent, also when the main one uses it as the shared one", async () => {
    configure({ api_url: URL_, bank_id: 'main', shared_bank_id: 'dev' })
    configure({ api_url: URL_, bank_id: 'dev' }, 'dev')
    expect((await sourceBanks(source, ['default', 'dev'])).map((b) => [b.bankId, b.agents.map((a) => a.id)])).toEqual([['main', ['default']], ['dev', ['dev', 'default']]])
  })

  it('a bank named as both own and shared comes once', async () => {
    configure({ api_url: URL_, bank_id: 'x', shared_bank_id: 'x' })
    expect(await sourceBanks(source, ['default'])).toMatchObject([{ bankId: 'x', agents: [{ id: 'default', use: 'own' }] }])
  })

  it('none without a config, with a damaged one, for a strange id, or for OpenClaw', async () => {
    expect(await sourceBanks(source, ALL)).toEqual([])
    configure({ api_url: URL_ })
    configure('{', 'dev')
    expect(await sourceBanks(source, ['dev', '../x'])).toEqual([])
    for (const damaged of ['[]', 'null', '"x"']) {
      configure(damaged, 'dev')
      expect(await sourceBanks(source, ['dev']), damaged).toEqual([])
    }
    expect(await sourceBanks({ ...source, kind: 'openclaw' }, ['default'])).toEqual([])
  })
})

describe('countHindsight', () => {
  const count = (fetchFn: typeof fetch = fetch, signal?: AbortSignal, agents = ALL) => countHindsight(source, agents, fetchFn, signal)

  it('none when an agent has no Hindsight, and no server is asked', async () => {
    const fetchFn = vi.fn()
    expect(await count(fetchFn, undefined, ['default'])).toEqual({ default: { state: 'none', count: 0 } })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('every bank is asked and counted once: the shared one with the main agent, an inherited one only with its owner', async () => {
    const { url, asked } = await serve({ main: 10, dev: 20, team: 100 })
    configure({ api_url: url, bank_id: 'main', shared_bank_id: 'team' })
    configure({ api_url: url, bank_id: 'dev', shared_bank_id: 'team' }, 'dev')
    expect(await count()).toEqual({
      default: { state: 'ready', count: 112 }, dev: { state: 'ready', count: 21 }, ops: { state: 'ready', count: 0 }
    })
    expect(asked.sort()).toEqual(['dev', 'main', 'team'])
  })

  it('a config with no bank is the bank "hermes"', async () => {
    configure({ api_url: (await serve({ hermes: 4 })).url })
    expect(await count(fetch, undefined, ['default'])).toEqual({ default: { state: 'ready', count: 5 } })
  })

  it('a bank nothing was written to is ready and empty', async () => {
    configure({ api_url: (await serve({})).url, bank_id: 'b' })
    expect((await count()).default).toEqual({ state: 'ready', count: 0 })
  })

  it('hindsight offline when the server does not answer, or answers with an error', async () => {
    configure({ api_url: 'http://127.0.0.1:1', bank_id: 'b' })
    expect((await count()).default).toEqual({ state: 'offline', count: 0 })
    configure({ api_url: await listen(createServer((_q, r) => void r.writeHead(500).end())), bank_id: 'b' })
    expect((await count()).default).toEqual({ state: 'offline', count: 0 })
  })

  it('a server that only holds the line is given up soon, and an abort stops the wait', async () => {
    configure({ api_url: await listen(createServer(() => {})), bank_id: 'b' })
    const stop = new AbortController()
    const waiting = count(fetch, stop.signal).catch((e: unknown) => decodeError(e)?.code)
    stop.abort()
    expect(await waiting).toBe('importer.cancelled')
    expect((await count()).default).toEqual({ state: 'offline', count: 0 })
  }, 10_000)

  it('a server that is not on this Mac is elsewhere, and is never contacted', async () => {
    const fetchFn = vi.fn()
    const broken = ['http://', 'https:///', 'http:', 'api.example.com', 'http://[', 'file://localhost/x']
    for (const api_url of [...broken, 'https://api.example.com', 'http://127.0.0.1.example.com', 'http://127.0.0.1@example.com', 'http://192.168.1.5:8888']) {
      configure({ api_url, bank_id: 'b' })
      expect((await count(fetchFn)).default, api_url).toEqual({ state: 'elsewhere', count: 0 })
      const [bank] = await sourceBanks(source, ['default'])
      expect(bank.elsewhere).toBe(true)
      expect(() => sourceClient(bank, { fetchFn })).toThrow()
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('the key goes to that server only, and is not in what is handed on', async () => {
    const seen: unknown[] = []
    const url = await listen(createServer((req, res) => {
      seen.push(req.headers.authorization)
      res.writeHead(req.headers.authorization === 'Bearer s3cret' ? 200 : 401).end(JSON.stringify({ nodes_by_fact_type: { world: 3 } }))
    }))
    configure({ api_url: url, bank_id: 'b', api_key: 's3cret' })
    const counted = await count(fetch, undefined, ['default'])
    expect(counted).toEqual({ default: { state: 'ready', count: 3 } })
    const banks = await sourceBanks(source, ['default'])
    expect(await sourceClient(banks[0]).stats('b')).toMatchObject({ byType: { world: 3 } })
    expect(seen).toEqual(['Bearer s3cret', 'Bearer s3cret'])
    expect(inspect([banks, counted], { depth: null, showHidden: true })).not.toContain('s3cret')

    // One that cannot stand in a header must not come back in the error either.
    configure({ api_url: url, bank_id: 'b', api_key: 's3cret\nx' })
    const e = await sourceClient((await sourceBanks(source, ['default']))[0]).stats('b').catch((x: unknown) => x)
    expect(inspect(e, { depth: null })).not.toContain('s3cret')
  })

  it('unreadable when trying again cannot help: a refused key, a bank name that is not one; what the other bank holds is counted', async () => {
    configure({ api_url: await listen(createServer((_q, r) => void r.writeHead(401).end())), bank_id: 'b', api_key: 'old' })
    expect((await count()).default).toEqual({ state: 'unreadable', count: 0 })
    const { url, asked } = await serve({ team: 6 })
    configure({ api_url: url, bank_id: 'not a/bank', shared_bank_id: 'team' })
    expect((await count()).default).toEqual({ state: 'unreadable', count: 7 })
    expect(asked).toEqual(['team'])
  })

  it('nor is one that a redirect leads to', async () => {
    const target = await serve({ b: 1 })
    configure({ api_url: await listen(createServer((_q, r) => void r.writeHead(302, { location: `${target.url}/v1/default/banks/b/stats` }).end())), bank_id: 'b' })
    expect((await count()).default).toEqual({ state: 'offline', count: 0 })
    expect(target.asked).toEqual([])
  })
})
