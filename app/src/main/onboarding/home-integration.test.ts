import { describe, expect, it, vi } from 'vitest'
import type { OnboardingStatus } from '../../shared/onboarding'
import { createHomeIntegration } from './home-integration'

function setup(status: OnboardingStatus) {
  let st = status
  const installSkill = vi.fn()
  const register = vi.fn(async () => undefined)
  const hi = createHomeIntegration({ status: () => st, installSkill })
  return { hi, installSkill, register, set: (s: OnboardingStatus) => (st = s) }
}

describe('engine home integration gate (C1)', () => {
  it('done (the existing owner): startup installs the skill and registers the MCP as before', async () => {
    const s = setup('done')
    s.hi.startup()
    expect(s.installSkill).toHaveBeenCalledTimes(1)
    await s.hi.mcpReady(s.register)
    expect(s.register).toHaveBeenCalledTimes(1)
  })

  for (const status of ['pending', 'in-progress'] as const) {
    it(`${status}: startup writes nothing into the engine home`, async () => {
      const s = setup(status)
      s.hi.startup()
      await s.hi.mcpReady(s.register)
      expect(s.installSkill).not.toHaveBeenCalled()
      expect(s.register).not.toHaveBeenCalled()
    })
  }

  it('finishing the wizard runs both writers', async () => {
    const s = setup('in-progress')
    s.hi.startup()
    await s.hi.mcpReady(s.register)
    expect(s.installSkill).not.toHaveBeenCalled()
    s.set('done')
    await s.hi.finished()
    expect(s.installSkill).toHaveBeenCalledTimes(1)
    expect(s.register).toHaveBeenCalledTimes(1)
  })

  it('finishing before the MCP server is up registers it when it comes up', async () => {
    const s = setup('pending')
    s.hi.startup()
    s.set('done')
    await s.hi.finished()
    expect(s.installSkill).toHaveBeenCalledTimes(1)
    await s.hi.mcpReady(s.register)
    expect(s.register).toHaveBeenCalledTimes(1)
  })

  it('a failing writer only logs', async () => {
    const s = setup('done')
    s.installSkill.mockImplementation(() => {
      throw new Error('EACCES')
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() => s.hi.startup()).not.toThrow()
    await expect(s.hi.mcpReady(vi.fn(async () => Promise.reject(new Error('x'))))).resolves.toBeUndefined()
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('engine home integration waits for the built-in engine (coexist check, 2026-12-10)', () => {
  function engineSetup() {
    let ready = false
    let cb: (() => void) | null = null
    const installSkill = vi.fn()
    const register = vi.fn(async () => undefined)
    const hi = createHomeIntegration({
      status: () => 'done',
      installSkill,
      engineReady: () => ready,
      onEngineReady: (f) => {
        cb = f
        return () => (cb = null)
      }
    })
    return { hi, installSkill, register, up: () => ((ready = true), cb?.()) }
  }

  it('before the engine is up nothing is written; both writers run once it is', async () => {
    const s = engineSetup()
    s.hi.startup()
    await s.hi.mcpReady(s.register)
    expect(s.installSkill).not.toHaveBeenCalled()
    expect(s.register).not.toHaveBeenCalled()
    s.up()
    await vi.waitFor(() => expect(s.register).toHaveBeenCalledTimes(1))
    expect(s.installSkill).toHaveBeenCalledTimes(1)
  })

  it('a registration that failed is retried once the engine is (again) up', async () => {
    const s = engineSetup()
    s.up()
    s.hi.startup()
    s.register.mockResolvedValueOnce({ failed: 1 } as never)
    await s.hi.mcpReady(s.register)
    expect(s.register).toHaveBeenCalledTimes(1)
    s.up()
    await vi.waitFor(() => expect(s.register).toHaveBeenCalledTimes(2))
    s.up()
    await new Promise((r) => setTimeout(r, 0))
    expect(s.register).toHaveBeenCalledTimes(2)
  })
})
