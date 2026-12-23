import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GATE_STATUS_PATH, kindOf, startGate, type Gate } from './gate'
import { Outbox } from './outbox'
import type { MemoryHome, Side } from './state'

const B = '/v1/default/banks/jarvis-default'
const st = (self: Side, home: Side, o: Partial<MemoryHome> = {}): MemoryHome => ({ version: 1, epoch: 1, self, home, copying: false, hold: false, ...o })

/** A Hindsight stand-in that records what it was asked. */
async function fakeHindsight(name: string) {
  const seen: { method: string; url: string; body: any }[] = []
  let status = 200
  let banks: string[] = []
  const s = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, body: b ? JSON.parse(b) : null })
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ from: name, banks: banks.map((bank_id) => ({ bank_id })), operation_id: b ? JSON.parse(b).operation_id : undefined }))
    })
  })
  await new Promise<void>((d) => s.listen(0, '127.0.0.1', d))
  return { seen, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, answer: (n: number) => void (status = n), has: (b: string[]) => void (banks = b), close: () => new Promise((d) => (s.closeAllConnections(), s.close(d))) }
}

let dir: string
const closers: (() => Promise<unknown>)[] = []
beforeEach(() => void (dir = fs.mkdtempSync(join(os.tmpdir(), 'memgate-'))))
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function pair() {
  const macHs = await fakeHindsight('mac')
  const vpsHs = await fakeHindsight('vps')
  const state = { mac: st('mac', 'mac'), vps: st('vps', 'mac') }
  const box = { mac: new Outbox(join(dir, 'mac')), vps: new Outbox(join(dir, 'vps')) }
  const gates = {} as Record<Side, Gate>
  const link = { up: true }
  const url = (s: Side) => (link.up ? `http://127.0.0.1:${gates[s].port}` : 'http://127.0.0.1:1')
  gates.mac = await startGate({ port: 0, state: () => state.mac, local: () => macHs.url, peer: () => url('vps'), outbox: box.mac, drainEveryMs: 60_000 })
  gates.vps = await startGate({ port: 0, state: () => state.vps, local: () => vpsHs.url, peer: () => url('mac'), outbox: box.vps, drainEveryMs: 60_000 })
  closers.push(macHs.close, vpsHs.close, () => gates.mac.close(), () => gates.vps.close())
  const call = async (s: Side, method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${gates[s].port}${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
    return { status: r.status, body: (await r.json()) as any }
  }
  return { macHs, vpsHs, state, box, gates, link, call }
}
const turn = (n: number) => ({ items: [{ content: `turn ${n}`, document_id: 's1', update_mode: 'append' }], async: true })

describe('kindOf', () => {
  it('keeps reads here and sends every change to the home', () => {
    expect(kindOf('GET', `${B}/memories/list`)).toBe('read')
    expect(kindOf('POST', `${B}/memories/recall`)).toBe('read')
    expect(kindOf('POST', `${B}/reflect`)).toBe('read')
    expect(kindOf('GET', '/health')).toBe('read')
    expect(kindOf('GET', `${B}/operations/x`)).toBe('operation')
    expect(kindOf('POST', `${B}/memories`)).toBe('retain')
    expect(kindOf('DELETE', `${B}/memories`)).toBe('write')
    expect(kindOf('POST', `${B}/consolidate`)).toBe('write')
    expect(kindOf('PUT', B)).toBe('write')
  })
})

describe('the memory gate', () => {
  it('reflect makes a missing bank: the copy asks the home, and alone answers only for a bank it has', async () => {
    const p = await pair()
    expect((await p.call('vps', 'POST', `${B}/reflect`, { query: 'x' })).body.from).toBe('mac')
    expect((await p.call('mac', 'POST', `${B}/reflect`, { query: 'x' })).body.from).toBe('mac')
    p.link.up = false
    expect((await p.call('vps', 'POST', `${B}/reflect`, { query: 'x' })).status).toBe(503)
    expect(p.vpsHs.seen.filter((s) => s.method === 'POST')).toEqual([])
    p.vpsHs.has(['jarvis-default'])
    expect((await p.call('vps', 'POST', `${B}/reflect`, { query: 'x' })).body.from).toBe('vps')
  })

  it('reads on the copy and writes on the home', async () => {
    const p = await pair()
    expect((await p.call('vps', 'POST', `${B}/memories/recall`, { query: 'x' })).body.from).toBe('vps')
    expect((await p.call('vps', 'POST', `${B}/memories`, turn(1))).body.from).toBe('mac')
    expect((await p.call('vps', 'DELETE', `${B}/documents/d1`)).body.from).toBe('mac')
    expect(p.vpsHs.seen.map((s) => s.url)).toEqual([`${B}/memories/recall`])
    expect(p.macHs.seen[0].body.operation_id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('keeps the turns while the home is away and delivers them in order, once', async () => {
    const p = await pair()
    p.link.up = false
    const a = await p.call('vps', 'POST', `${B}/memories`, turn(1))
    const b = await p.call('vps', 'POST', `${B}/memories`, turn(2))
    expect([a.status, b.status, a.body.success, a.body.bank_id]).toEqual([200, 200, true, 'jarvis-default'])
    // Nobody waits for it: the bot may go on.
    expect((await p.call('vps', 'GET', `${B}/operations/${a.body.operation_id}`)).body.status).toBe('completed')
    expect(fs.statSync(join(dir, 'vps', fs.readdirSync(join(dir, 'vps'))[0])).mode & 0o777).toBe(0o600)
    // A restart of this machine loses nothing.
    expect(new Outbox(join(dir, 'vps')).size()).toBe(2)
    // Any other change fails plainly.
    expect((await p.call('vps', 'DELETE', `${B}/documents/d1`)).status).toBe(502)
    p.link.up = true
    await p.gates.vps.drain()
    expect(p.gates.vps.waiting()).toBe(0)
    expect(p.macHs.seen.map((s) => [s.body.items[0].content, s.body.operation_id])).toEqual([['turn 1', a.body.operation_id], ['turn 2', b.body.operation_id]])
  })

  it('holds the writes during a switch, then sends them to the new home', async () => {
    const p = await pair()
    p.state.mac.hold = p.state.vps.hold = true
    await p.call('mac', 'POST', `${B}/memories`, turn(1))
    expect((await p.call('mac', 'DELETE', `${B}/documents/d1`)).status).toBe(503)
    expect((await p.call('mac', 'POST', `${B}/memories/recall`, { query: 'x' })).body.from).toBe('mac')
    await p.gates.mac.drain()
    expect(p.gates.mac.waiting()).toBe(1)
    p.state.mac = st('mac', 'vps', { epoch: 2 })
    p.state.vps = st('vps', 'vps', { epoch: 2 })
    await p.gates.mac.drain()
    expect(p.vpsHs.seen.map((s) => s.body.items[0].content)).toEqual(['turn 1'])
    expect(p.macHs.seen.map((s) => s.url)).toEqual([`${B}/memories/recall`])
  })

  it('never sends a write round in circles when both think the other is the home', async () => {
    const p = await pair()
    p.state.mac = st('mac', 'vps')
    expect((await p.call('vps', 'POST', `${B}/memories`, turn(1))).status).toBe(200)
    expect(p.gates.vps.waiting()).toBe(1)
    expect([...p.macHs.seen, ...p.vpsHs.seen]).toEqual([])
  })

  it('sets a write aside that the home will never take, and goes on', async () => {
    const p = await pair()
    p.link.up = false
    await p.call('vps', 'POST', `${B}/memories`, turn(1))
    p.link.up = true
    p.macHs.answer(422)
    await p.gates.vps.drain()
    expect(p.gates.vps.waiting()).toBe(0)
    expect(fs.readdirSync(join(dir, 'vps'))[0]).toMatch(/\.bad$/)
  })

  it('reads from the home until the first copy is complete', async () => {
    const p = await pair()
    p.state.vps.copying = true
    expect((await p.call('vps', 'POST', `${B}/memories/recall`, { query: 'x' })).body.from).toBe('mac')
  })

  it('tells its state', async () => {
    const p = await pair()
    expect((await p.call('vps', 'GET', GATE_STATUS_PATH)).body).toMatchObject({ self: 'vps', home: 'mac', epoch: 1, waiting: 0 })
  })
})
