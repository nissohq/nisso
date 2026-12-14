// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { onboardingHandlers } from './ipc'
import type { OnboardingService } from './service'

function fakeSvc() {
  return {
    state: vi.fn(async () => ({ step: 'owner' })),
    advance: vi.fn(async (p: unknown) => ({ ok: true, state: { p } })),
    back: vi.fn(async () => ({ step: 'owner' })),
    saveKey: vi.fn(async (provider: string) => ({ provider, model: 'm' })),
    sendFirstTask: vi.fn(async () => ({ storedId: 's1' })),
    restart: vi.fn(async () => ({ step: 'owner', status: 'in-progress' })),
    cancel: vi.fn(async () => ({ step: 'owner', status: 'done' }))
  }
}

describe('onboardingHandlers', () => {
  it('handlers delegate to the service', async () => {
    const svc = fakeSvc()
    const providers = vi.fn(async () => ({ brands: [], others: [{ slug: 'anthropic', name: 'Anthropic', auth: 'key' as const, recommended: true, keyUrl: null }] }))
    const h = onboardingHandlers(svc as unknown as OnboardingService, { providers })
    expect(await h[IPC.onboardingState]()).toEqual({ step: 'owner' })
    await h[IPC.onboardingAdvance]({ step: 'owner', ownerName: 'G' })
    expect(svc.advance).toHaveBeenCalledWith({ step: 'owner', ownerName: 'G' })
    await h[IPC.onboardingBack]()
    expect(await h[IPC.onboardingProviders]()).toMatchObject({ others: [{ slug: 'anthropic' }] })
    expect(await h[IPC.onboardingSaveKey]('anthropic', 'sk-x')).toEqual({ provider: 'anthropic', model: 'm' })
    expect(svc.saveKey).toHaveBeenCalledWith('anthropic', 'sk-x')
    expect(await h[IPC.onboardingFirstTask]('Hi')).toEqual({ storedId: 's1' })
    expect(await h[IPC.onboardingRestart]()).toMatchObject({ status: 'in-progress' })
    await h[IPC.onboardingCancel]()
    for (const m of ['back', 'restart', 'cancel'] as const) expect(svc[m]).toHaveBeenCalledTimes(1)
  })

  it('a failed saveKey error carries only the code', async () => {
    const svc = fakeSvc()
    const h = onboardingHandlers(svc as unknown as OnboardingService, { providers: async () => ({ brands: [], others: [] }) })
    svc.saveKey.mockRejectedValueOnce(new LocalizedError('onboarding.keyInvalid', { echo: 'sk-ant-SECRET' }))
    let err: unknown
    try {
      await h[IPC.onboardingSaveKey]('anthropic', 'sk-ant-SECRET')
    } catch (e) {
      err = e
    }
    expect(decodeError(err)?.code).toBe('onboarding.keyInvalid')
    expect(String((err as Error).message)).not.toContain('SECRET')

    svc.saveKey.mockRejectedValueOnce(new Error('raw sk-ant-SECRET'))
    try {
      await h[IPC.onboardingSaveKey]('anthropic', 'sk-ant-SECRET')
    } catch (e) {
      err = e
    }
    expect(decodeError(err)?.code).toBe('onboarding.keySaveFailed')
    expect(String((err as Error).message)).not.toContain('SECRET')
  })

  it('non-string arguments are refused', async () => {
    const h = onboardingHandlers(fakeSvc() as unknown as OnboardingService, { providers: async () => ({ brands: [], others: [] }) })
    await expect(h[IPC.onboardingSaveKey](1, {})).rejects.toThrow(/onboarding\.keySaveFailed|onboarding\.keyEmpty/)
    await expect(h[IPC.onboardingFirstTask](null)).rejects.toThrow(/onboarding\.firstTaskFailed/)
  })
})
