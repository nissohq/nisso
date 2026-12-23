import { beforeEach, describe, expect, it } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import { memoryControl } from './control'
import type { EndInfo, MemoryEnd } from './end'
import type { MemoryHome, Side } from './state'

/** Two memories without a database: rows, a slot, a subscription. What matters here is the order and the way back. */
class Fake {
  state: MemoryHome | null = null
  rows = 10
  slot = false
  sub = false
  lost = false
  model = true
  version = '0.9.1'
  schema = 's1'
  free = 1e12
  fail = ''
  errors = 0
  blocked = false
  log: string[]
  peer!: Fake
  constructor(readonly side: Side, log: string[]) {
    this.log = log
  }
  end(): MemoryEnd {
    const t = <T>(name: string, f: () => T) => async (): Promise<T> => {
      this.log.push(`${this.side}.${name}`)
      if (this.fail === name) {
        this.fail = ''
        throw new Error(`${name} broke`)
      }
      return f()
    }
    return {
      info: async (): Promise<EndInfo> => ({ state: this.state, version: this.version, schema: this.schema, waiting: 0, freeBytes: this.free, databaseBytes: 1e9 }),
      conn: async () => ({ port: 1, user: 'u', password: 'p', db: 'd' }),
      apply: async (s) => t(`apply(${s ? `${s.home}${s.hold ? ',hold' : ''}${s.copying ? ',copying' : ''}` : 'null'})`, () => void (this.state = s))(),
      configure: t('configure', () => undefined),
      modelWorks: async () => this.model,
      publish: t('publish', () => undefined),
      exportTo: t('exportTo', () => void ((this.slot = true), (this.lost = false))),
      restoreFrom: t('restoreFrom', () => void ((this.rows = this.peer.rows), (this.schema = this.peer.schema), (this.blocked = false), (this.errors = 0))),
      makeSlot: t('makeSlot', () => void ((this.slot = true), (this.lost = false))),
      dropSlot: t('dropSlot', () => void (this.slot = false)),
      link: async () => (this.slot ? { active: true, lost: this.lost, behindBytes: 0 } : null),
      position: async () => '0/1',
      reached: async () => {
        if (this.peer.blocked) {
          this.peer.errors++
          return false
        }
        if (this.slot && this.peer.sub) this.peer.rows = this.rows
        return this.slot && this.peer.sub
      },
      subscribe: t('subscribe', () => void (this.sub = true)),
      reconnect: async () => undefined,
      subscribed: async () => this.sub,
      applyErrors: async () => this.errors,
      unsubscribe: t('unsubscribe', () => void (this.sub = false)),
      counts: async () => ({ memory_units: this.rows }),
      sequences: async () => ({ s: 5 }),
      raiseSequences: t('raiseSequences', () => undefined),
      indexes: async () => ({}),
      addIndexes: async () => 0
    } as MemoryEnd
  }
}

let log: string[]
let mac: Fake
let vps: Fake
let clock: number
const control = () =>
  memoryControl({
    ends: { mac: mac.end(), vps: vps.end() },
    tunnel: async () => undefined,
    carry: { fileOn: async (s) => `/${s}`, send: async () => void log.push('send'), clean: async (s) => void log.push(`clean ${s}`) },
    sleep: async (ms) => void (clock += ms),
    now: () => clock
  })
const code = async (p: Promise<unknown>): Promise<string | undefined> => p.then(() => 'no error', (e) => decodeError(e)?.code ?? (e as Error).message)
const st = (self: Side, home: Side, epoch: number, more: Partial<MemoryHome> = {}): MemoryHome => ({ version: 1, epoch, self, home, copying: false, hold: false, ...more })

beforeEach(() => {
  log = []
  clock = 0
  mac = new Fake('mac', log)
  vps = new Fake('vps', log)
  mac.peer = vps
  vps.peer = mac
  mac.rows = 100
  vps.rows = 0
})

describe('the memory gets a second machine', () => {
  it('copies while the home goes on, and the copy answers for itself only when it is complete', async () => {
    await control().connect('mac')
    expect(vps.rows).toBe(100)
    expect(mac.state).toEqual(st('mac', 'mac', 1))
    expect(vps.state).toEqual(st('vps', 'mac', 1))
    expect(log.indexOf('vps.apply(mac,copying)')).toBeLessThan(log.indexOf('mac.exportTo'))
    expect(log.indexOf('vps.subscribe')).toBeLessThan(log.indexOf('vps.apply(mac)'))
    expect(log).toContain('clean mac')
    expect(log).toContain('clean vps')
  })

  it('a copy that breaks leaves the home alone as it was, with nothing that fills its disk', async () => {
    vps.fail = 'restoreFrom'
    expect(await code(control().connect('mac'))).toBe('restoreFrom broke')
    expect(mac.state).toBeNull()
    expect(mac.slot).toBe(false)
    expect(vps.state?.copying).toBe(true)
    expect(log).toContain('clean vps')
    await control().connect('mac')
    expect(vps.state?.copying).toBe(false)
  })

  it('refuses other versions and too little room before anything is copied', async () => {
    vps.version = '0.9.2'
    expect(await code(control().connect('mac'))).toBe('memhome.versions')
    vps.version = '0.9.1'
    vps.free = 1e9
    expect(await code(control().connect('mac'))).toBe('memhome.noRoom')
    expect(log).not.toContain('mac.exportTo')
  })
})

describe('a Mac without a record meets a VPS that is the home', () => {
  beforeEach(() => {
    vps.state = st('vps', 'vps', 4)
    vps.rows = 500
  })
  it('an empty Mac becomes the copy', async () => {
    mac.rows = 0
    await control().connect('mac')
    expect([mac.rows, vps.rows]).toEqual([500, 500])
    expect([mac.state, vps.state]).toEqual([st('mac', 'vps', 4), st('vps', 'vps', 4)])
  })
  it('with memories on both nothing is written over', async () => {
    expect(await code(control().connect('mac'))).toBe('memhome.twoMemories')
    expect([mac.rows, vps.rows, mac.state]).toEqual([100, 500, null])
    expect(log).toEqual([])
  })
})

describe('the memory moves', () => {
  beforeEach(async () => {
    await control().connect('mac')
    log.length = 0
  })

  it('there and back: held on both, compared, then turned', async () => {
    await control().moveTo('vps')
    expect([mac.state, vps.state]).toEqual([st('mac', 'vps', 2), st('vps', 'vps', 2)])
    expect([vps.slot, mac.sub, mac.slot, vps.sub]).toEqual([true, true, false, false])
    expect(log.indexOf('mac.apply(mac,hold)')).toBeLessThan(log.indexOf('vps.unsubscribe'))
    // The old home follows before the new one takes anything: nothing written there can be missed.
    expect(log.indexOf('mac.subscribe')).toBeLessThan(log.indexOf('vps.apply(vps)'))
    await control().moveTo('mac')
    expect([mac.state?.home, vps.state?.home, mac.state?.epoch]).toEqual(['mac', 'mac', 3])
  })

  it.each([
    ['vps', 'raiseSequences'],
    ['vps', 'unsubscribe'],
    ['mac', 'dropSlot'],
    ['vps', 'publish'],
    ['vps', 'makeSlot'],
    ['mac', 'subscribe']
  ] as const)('a failure at %s.%s puts the old order back, following and unheld', async (side, step) => {
    ;(side === 'mac' ? mac : vps).fail = step
    expect(await code(control().moveTo('vps'))).toBe(`${step} broke`)
    expect([mac.state, vps.state]).toEqual([st('mac', 'mac', 1), st('vps', 'mac', 1)])
    expect([mac.slot, vps.sub, vps.slot, mac.sub]).toEqual([true, true, false, false])
    await control().moveTo('vps')
    expect(vps.state?.home).toBe('vps')
  })

  it('does not turn when the two differ, or when the new home has no model', async () => {
    const e = control()
    vps.model = false
    expect(await code(e.moveTo('vps'))).toBe('memhome.noModel')
    expect(log).not.toContain('mac.apply(mac,hold)')
    vps.model = true
    const ends = { mac: mac.end(), vps: { ...vps.end(), counts: async () => ({ memory_units: 99 }) } }
    const c = memoryControl({ ends, tunnel: async () => undefined, carry: { fileOn: async () => '', send: async () => undefined, clean: async () => undefined }, sleep: async () => undefined })
    expect(await code(c.moveTo('vps'))).toBe('memhome.differs')
    expect(mac.state).toEqual(st('mac', 'mac', 1))
  })

  it('a copy that does not catch up in time is not waited for with the bots held', async () => {
    vps.sub = false
    expect(await code(control().moveTo('vps'))).toBe('memhome.notLevel')
    expect(log).not.toContain('mac.apply(mac,hold)')
  })
})

describe('healing', () => {
  beforeEach(async () => {
    await control().connect('mac')
    log.length = 0
  })

  it('changes nothing when all is well', async () => {
    expect(await control().heal()).toBe('nothing')
    expect(log).toEqual([])
  })

  it('a crash while the bots were held: released', async () => {
    mac.state = st('mac', 'mac', 1, { hold: true })
    vps.state = st('vps', 'mac', 1, { hold: true })
    await control().heal()
    expect([mac.state?.hold, vps.state?.hold]).toEqual([false, false])
    expect(log).not.toContain('mac.exportTo')
  })

  it('a crash after the turn, before the old home heard of it: it follows, without a new copy', async () => {
    vps.sub = false
    vps.slot = true
    mac.slot = false
    mac.sub = true
    mac.state = st('mac', 'mac', 1, { hold: true })
    vps.state = st('vps', 'vps', 2)
    expect(await control().heal()).toBe('followed')
    expect(mac.state).toEqual(st('mac', 'vps', 2))
    expect(log).not.toContain('vps.exportTo')
  })

  it('a crash in the middle of the turn, a lost slot, or another table version: copied again from the home', async () => {
    vps.sub = false
    mac.slot = false
    expect(await control().heal()).toBe('copied')
    expect([mac.slot, vps.sub, vps.state?.copying]).toEqual([true, true, false])
    mac.lost = true
    expect(await control().heal()).toBe('copied')
    mac.schema = 's2'
    expect(await control().heal()).toBe('copied')
    expect(await control().heal()).toBe('nothing')
  })

  it('taken over while the home was away: when it is back it becomes the copy', async () => {
    await control().moveTo('vps')
    await control().takeOver('mac')
    expect(mac.state).toEqual(st('mac', 'mac', 4))
    mac.rows = 120
    expect(await control().heal()).toBe('copied')
    expect(vps.rows).toBe(120)
    expect(vps.state).toEqual(st('vps', 'mac', 4))
    // Its own slot, from when it was the home, would hold back its disk for nobody.
    expect(vps.slot).toBe(false)
  })

  it('the home was installed anew: its empty memory never goes over the one that is left', async () => {
    await control().moveTo('vps')
    vps.state = st('vps', 'mac', 1, { copying: true })
    vps.rows = 0
    vps.slot = false
    vps.sub = false
    log.length = 0
    expect(await code(control().heal())).toBe('memhome.homeGone')
    expect(log).toEqual([])
    await control().takeOver('mac')
    expect(await control().heal()).toBe('copied')
    expect([mac.rows, vps.rows, mac.state?.home]).toEqual([100, 100, 'mac'])
  })

  it('held by a switch that was cut off, and the other machine is away: the owner may go on', async () => {
    mac.state = st('mac', 'mac', 1, { hold: true })
    // The other one had turned, and this one never heard: the higher number wins.
    vps.state = st('vps', 'vps', 2)
    ;[mac.slot, vps.sub, vps.slot, mac.sub] = [false, false, true, true]
    await control().takeOver('mac')
    expect(mac.state).toEqual(st('mac', 'mac', 3))
    expect(await control().heal()).toBe('copied')
    expect(vps.state).toEqual(st('vps', 'mac', 3))
  })

  it('a copy that can never write what comes over is made again; a passing error is not', async () => {
    vps.errors = 5
    expect(await control().heal()).toBe('nothing')
    vps.blocked = true
    expect(await control().heal()).toBe('copied')
    expect(await control().heal()).toBe('nothing')
  })

  it('other program versions: left alone until the update', async () => {
    vps.version = '0.9.0'
    mac.lost = true
    expect(await control().heal()).toBe('update')
    expect(log).toEqual([])
  })
})
