// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { peerHostLabel, peerTransport, type HomeState } from '../../shared/homebase'
import {
  commitPending,
  discardPending,
  discardStalePending,
  onHomeState,
  peerAddress,
  readHomeState,
  readHomeStateDetailed,
  readPending,
  resolve,
  roleOf,
  writeHomeState,
  writePending
} from './state'

const dirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'homebase-'))
  dirs.push(d)
  return join(d, 'homebase')
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const MAC = 'mac-1111'
const VPS = 'vps-2222'
const state = (o: Partial<HomeState> = {}): HomeState => ({
  homeId: '6f1c2a4e-1111-4222-8333-944455556666',
  generation: 1,
  home: MAC,
  since: 1_700_000_000_000,
  peers: [{ id: VPS, kind: 'vps', name: 'VPS', tailnetName: 'nisso-vps', url: 'https://nisso-vps.tail.ts.net' }],
  ...o
})

describe('homebase state', () => {
  it('no file means home', () => {
    const dir = tmp()
    expect(readHomeState(dir)).toBeNull()
    expect(readHomeStateDetailed(dir)).toEqual({ state: null, corrupt: false })
    expect(roleOf(null, MAC)).toBe('home')
    expect(fs.existsSync(dir)).toBe(false) // reading writes nothing
  })

  it('home and guest by id', () => {
    const dir = tmp()
    writeHomeState(dir, state())
    const s = readHomeState(dir)
    expect(s).toEqual(state())
    expect(roleOf(s, MAC)).toBe('home')
    expect(roleOf(s, VPS)).toBe('guest')
  })

  it('schema 3 (spec https pairing §8.2): an https peer is written as 3 with its address; a tailnet home stays 2', () => {
    const dir = tmp()
    writeHomeState(dir, state({ schema: 2, mode: 'shared' }))
    const file = join(dir, 'home.json')
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schema).toBe(2)
    const old = readHomeState(dir)!.peers[0]
    expect(peerTransport(old)).toBe('tailnet')
    expect(peerAddress(old)).toEqual({ kind: 'tailnet', host: 'nisso-vps', port: 443 })
    expect(peerHostLabel(old)).toBe('nisso-vps')
    const vps = { id: VPS, kind: 'vps' as const, name: 'VPS', transport: 'https' as const, url: 'https://203.0.113.7:47843', address: { kind: 'ip' as const, host: '203.0.113.7', port: 47843 } }
    const mac = { id: MAC, kind: 'mac' as const, name: 'Mac', transport: 'https' as const, url: '', address: null }
    writeHomeState(dir, state({ schema: 2, mode: 'shared', peers: [mac, vps] }))
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schema).toBe(3)
    const now = readHomeState(dir)!
    expect(now.peers).toEqual([mac, vps])
    expect(peerHostLabel(now.peers[1])).toBe('203.0.113.7:47843')
    expect(peerAddress(now.peers[0])).toBeNull()
  })

  it('higher generation wins', () => {
    const local = state({ generation: 3, home: MAC })
    const remote = state({ generation: 4, home: VPS })
    expect(resolve(local, remote, MAC)).toBe('guest')
    expect(resolve(local, remote, VPS)).toBe('home')
    expect(resolve(remote, local, MAC)).toBe('guest') // order of the arguments does not matter
    expect(resolve(local, null, MAC)).toBe('home')
  })

  it('equal generation different home is conflict', () => {
    expect(resolve(state({ generation: 5, home: MAC }), state({ generation: 5, home: VPS }), MAC)).toBe('conflict')
    expect(resolve(state({ generation: 5, home: MAC }), state({ generation: 5, home: VPS }), VPS)).toBe('conflict')
  })

  it('equal generation same home agrees', () => {
    expect(resolve(state({ generation: 5 }), state({ generation: 5 }), MAC)).toBe('home')
    expect(resolve(state({ generation: 5 }), state({ generation: 5 }), VPS)).toBe('guest')
  })

  it('corrupt file is reported, not treated as home', () => {
    const dir = tmp()
    fs.mkdirSync(dir, { recursive: true })
    for (const bad of ['{not json', JSON.stringify({ homeId: 'x', generation: 'one', home: MAC }), '[]']) {
      fs.writeFileSync(join(dir, 'home.json'), bad)
      expect(readHomeState(dir)).toBeNull()
      expect(readHomeStateDetailed(dir)).toEqual({ state: null, corrupt: true })
    }
  })

  it('pending commit and discard', () => {
    const dir = tmp()
    writeHomeState(dir, state({ generation: 1 }))
    expect(readPending(dir)).toBeNull()
    writePending(dir, state({ generation: 2, home: VPS }))
    expect(readPending(dir)).toEqual(state({ generation: 2, home: VPS }))
    expect(readHomeState(dir)?.generation).toBe(1) // pending is not committed yet
    expect(commitPending(dir)).toEqual(state({ generation: 2, home: VPS }))
    expect(readHomeState(dir)).toEqual(state({ generation: 2, home: VPS }))
    expect(readPending(dir)).toBeNull()

    writePending(dir, state({ generation: 3 }))
    discardPending(dir)
    expect(readPending(dir)).toBeNull()
    expect(readHomeState(dir)?.generation).toBe(2)
    expect(() => commitPending(dir)).toThrow()
    discardPending(dir) // a missing pending file is fine
  })

  it('stale pending is discarded', () => {
    const dir = tmp()
    writeHomeState(dir, state({ generation: 4 }))
    writePending(dir, state({ generation: 3, home: VPS }))
    expect(discardStalePending(dir, 4)).toBe(true)
    expect(readPending(dir)).toBeNull()

    writePending(dir, state({ generation: 4, home: VPS }))
    expect(discardStalePending(dir, 4)).toBe(true)
    expect(readPending(dir)).toBeNull()

    writePending(dir, state({ generation: 5, home: VPS }))
    expect(discardStalePending(dir, 4)).toBe(false)
    expect(readPending(dir)?.generation).toBe(5)
  })

  it('writes atomically: no temp file is left behind', () => {
    const dir = tmp()
    writeHomeState(dir, state())
    writePending(dir, state({ generation: 2 }))
    expect(fs.readdirSync(dir).sort()).toEqual(['home.json', 'home.last-good.json', 'home.pending.json'])
  })
})

describe('home.json v2: mode', () => {
  it('reads a v1 file as move mode and keeps shared mode through a write', async () => {
    const { homeMode } = await import('../../shared/homebase')
    const { roleOf, resolve, writeHomeState } = await import('./state')
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'state-v2-'))
    try {
      const v1 = { homeId: 'h', generation: 1, home: 'a', since: 1, peers: [] }
      fs.writeFileSync(join(dir, 'home.json'), JSON.stringify(v1))
      expect(homeMode(readHomeState(dir))).toBe('move')
      expect(roleOf(readHomeState(dir), 'b')).toBe('guest')
      writeHomeState(dir, { ...v1, schema: 2, mode: 'shared' })
      expect(readHomeState(dir)?.mode).toBe('shared')
      expect(roleOf(readHomeState(dir), 'b')).toBe('home')
      const s = readHomeState(dir)!
      expect(resolve(s, { ...s, home: 'b' }, 'a')).toBe('home')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('who wants to know', () => {
  it('hears of every state that comes in force, also of a switch; one that fails keeps nothing from the others', () => {
    const dir = tmp()
    const homes: (string | undefined)[] = []
    const off = [onHomeState(() => { throw new Error('x') }), onHomeState(() => void homes.push(readHomeState(dir)?.home))]
    writeHomeState(dir, state())
    writePending(dir, state({ generation: 2, home: VPS }))
    expect(homes).toEqual([MAC])
    commitPending(dir)
    expect(homes).toEqual([MAC, VPS])
    for (const f of off) f()
    writeHomeState(dir, state())
    expect(homes).toHaveLength(2)
  })
})
