// @vitest-environment node
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reachable, type Probe } from './reach'

let server: http.Server
let origin: string
let asked: http.IncomingMessage[]
let answer: (q: http.IncomingMessage, r: http.ServerResponse) => void
const probe = (o: Partial<Probe> = {}): Probe => ({ path: '/api/ping', headers: {}, ok: (b) => (b as { id?: string }).id === 'm1', ...o })

beforeEach(async () => {
  asked = []
  answer = (q, r) => void (q.url === '/api/ping' ? r.end(JSON.stringify({ nisso: true, id: 'm1' })) : r.writeHead(404).end('{}'))
  server = http.createServer((q, r) => {
    asked.push(q)
    answer(q, r)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  vi.restoreAllMocks()
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

it('asks what the probe says', async () => {
  expect(await reachable(origin, { probe: probe() })).toBe(true)
  expect(await reachable(origin, { probe: probe({ ok: () => false }) })).toBe(false)
  expect(await reachable(origin, { probe: probe({ path: '/other' }) })).toBe(false)
})

it('sends the headers of the probe, under the name of the address', async () => {
  const u = new URL(origin)
  expect(await reachable(`http://mac.tail.ts.net:${u.port}`, { lookup: async () => ['127.0.0.1'], probe: probe({ headers: { 'X-Nisso-Try': '7', Host: 'elsewhere' } }) })).toBe(true)
  expect(asked[0].headers).toMatchObject({ 'x-nisso-try': '7', host: `mac.tail.ts.net:${u.port}` })
})

it("without a probe it is the guests' echo", async () => {
  answer = (q, r) => void r.end(JSON.stringify({ ping: q.headers['x-nisso-ping'] }))
  expect(await reachable(origin)).toBe(true)
  expect(await reachable(origin)).toBe(true)
  expect(asked.map((q) => [q.method, q.url])).toEqual([['GET', '/guest/ping'], ['GET', '/guest/ping']])
  const [a, b] = asked.map((q) => q.headers['x-nisso-ping'])
  expect(a).toMatch(/^[0-9a-f]{32}$/)
  expect(b).not.toBe(a)
})

it('a probe is looked up, limited and checked as the echo is', async () => {
  const ok = vi.fn(() => true)
  const yes = probe({ ok })
  expect(await reachable('https://mac.tail.ts.net', { lookup: async () => [], probe: yes })).toBe(false)
  // Plain http behind it: no certificate, no proof.
  expect(await reachable(origin.replace('http:', 'https:'), { probe: yes })).toBe(false)
  answer = (_q, r) => void r.end(JSON.stringify({ x: 'y'.repeat(9000) }))
  expect(await reachable(origin, { probe: yes })).toBe(false)
  answer = (_q, r) => void r.writeHead(502).end('{}')
  expect(await reachable(origin, { probe: yes })).toBe(false)
  answer = (_q, r) => void r.writeHead(302, { location: origin }).end('{}')
  expect(await reachable(origin, { probe: yes })).toBe(false)
  answer = (_q, r) => void r.end('no json')
  expect(await reachable(origin, { probe: yes })).toBe(false)
  expect(ok).not.toHaveBeenCalled()
  answer = (_q, r) => void r.end('null')
  expect(await reachable(origin, { probe: probe() })).toBe(false) // its ok() throws
})

it('a probe that gets no answer ends when it is given up, or when its time is over', async () => {
  answer = () => undefined
  const giveUp = new AbortController()
  const first = reachable(origin, { signal: giveUp.signal, probe: probe() })
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  giveUp.abort()
  expect(await first).toBe(false)
  const over = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(over.signal)
  const second = reachable(origin, { probe: probe() })
  await vi.waitFor(() => expect(asked).toHaveLength(2))
  expect(timeout).toHaveBeenCalledWith(10_000)
  over.abort()
  expect(await second).toBe(false)
})
