// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Engine, EngineStatus } from './types'
import { gatewayActiveAgents, idleRestarter } from './idle-restart'
import { builtinLayout } from './paths'
import { isolateHome, tempUserData } from './fixtures'

function fake(status: EngineStatus) {
  const calls: string[] = []
  const e = {
    st: status,
    status: () => e.st,
    stop: vi.fn(async () => void calls.push('stop')),
    start: vi.fn(async () => void calls.push('start'))
  }
  return { e, engine: e as unknown as Engine, calls }
}

describe('idleRestarter (review I4)', () => {
  it('an active turn defers the restart until it ends', async () => {
    const { e, engine, calls } = fake('running')
    let busy = true
    let ticks = 0
    const sleep = async () => {
      if (++ticks === 3) busy = false
    }
    await idleRestarter({ engine, busy: () => busy, sleep })()
    expect(ticks).toBe(3)
    expect(calls).toEqual(['stop', 'start'])
    expect(e.stop).toHaveBeenCalledTimes(1)
  })

  it('a restart during an in-flight start waits for it to settle; concurrent requests join', async () => {
    const { e, engine, calls } = fake('starting')
    const seen: string[] = []
    const sleep = async () => {
      seen.push(`sleep:${calls.length}`)
      e.st = 'running'
    }
    const r = idleRestarter({ engine, busy: () => false, sleep })
    const [a, b] = [r(), r()]
    expect(a).toBe(b)
    await a
    expect(seen).toEqual(['sleep:0'])
    expect(calls).toEqual(['stop', 'start'])
  })

  it('an engine that stopped while waiting is left alone', async () => {
    const { e, engine, calls } = fake('running')
    const sleep = async () => {
      e.st = 'stopped'
    }
    await idleRestarter({ engine, busy: () => true, sleep })()
    expect(calls).toEqual([])
  })

  it('gatewayActiveAgents sums active_agents over the default and named profiles', () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    expect(gatewayActiveAgents(layout)).toBe(0)
    fs.mkdirSync(join(layout.home, 'profiles', 'nim'), { recursive: true })
    fs.writeFileSync(join(layout.home, 'gateway_state.json'), JSON.stringify({ active_agents: 0 }))
    fs.writeFileSync(join(layout.home, 'profiles', 'nim', 'gateway_state.json'), JSON.stringify({ active_agents: 2 }))
    expect(gatewayActiveAgents(layout)).toBe(2)
  })
})
