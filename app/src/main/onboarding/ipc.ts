import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { AdvancePayload, LocalModelChoice, ProviderChoices } from '../../shared/onboarding'
import type { createAdmin } from '../admin/admin'
import type { EngineHttp } from '../engine-api/http'
import { findLocalServers, probeLocalServer, useLocalModel } from './local-models'
import { saveKeyAndModel } from './providers'
import type { OnboardingService } from './service'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handlers = Record<string, (...args: any[]) => any>

const choiceOf = (v: unknown): LocalModelChoice => {
  const c = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const s = (x: unknown): string => (typeof x === 'string' ? x : '')
  return { baseUrl: s(c.baseUrl), key: s(c.key), model: s(c.model) }
}

/** Runs a call that is given a key: its failure is passed on as a code only, without params or the original text. */
async function codeOnly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    throw new LocalizedError(decodeError(e)?.code ?? 'onboarding.keySaveFailed')
  }
}

/** Setting up a provider or a local model for a bot from Settings, and the search for local servers (all REMOTE_POLICY
 * 'denied': the servers are this Mac's, and keys are typed only here). */
export function providerHandlers(d: { http: EngineHttp; admin: ReturnType<typeof createAdmin>; profile: (p?: string) => string }): Handlers {
  return {
    [IPC.localServers]: () => findLocalServers(),
    [IPC.localProbe]: (url: unknown, key: unknown) => codeOnly(() => probeLocalServer(String(url ?? ''), String(key ?? ''))),
    [IPC.modelAddKey]: async (provider: unknown, key: unknown, profile?: string) => {
      const p = d.profile(profile)
      // The memory's own model is the setup's business, and the engine's: not touched from here.
      return codeOnly(() => saveKeyAndModel({ http: d.http, admin: d.admin, layout: null, memory: false }, String(provider ?? ''), String(key ?? ''), p))
    },
    [IPC.modelUseLocal]: async (choice: unknown, profile?: string) => {
      const p = d.profile(profile)
      return codeOnly(() => useLocalModel(d, choiceOf(choice), p))
    }
  }
}

/** Onboarding IPC (`onboarding*`, all REMOTE_POLICY 'denied'). The key of `onboardingSaveKey` goes straight to the
 * service and never into an error message: a failure is re-thrown as its code only, without params. */
export function onboardingHandlers(svc: OnboardingService, d: { providers: () => Promise<ProviderChoices> }): Handlers {
  return {
    [IPC.onboardingState]: () => svc.state(),
    [IPC.onboardingAdvance]: (p: AdvancePayload) => svc.advance(p),
    [IPC.onboardingBack]: () => svc.back(),
    [IPC.onboardingProviders]: () => d.providers(),
    [IPC.onboardingSaveKey]: async (provider: unknown, key: unknown) => {
      if (typeof provider !== 'string' || typeof key !== 'string') throw new LocalizedError('onboarding.keySaveFailed')
      return codeOnly(() => svc.saveKey(provider, key))
    },
    [IPC.onboardingClaudeStatus]: () => svc.claudeStatus(),
    [IPC.onboardingClaudeLogin]: () => svc.claudeLogin(),
    [IPC.onboardingClaudeLoginCancel]: () => svc.claudeLoginCancel(),
    [IPC.onboardingClaudeLoginUrl]: () => svc.claudeLoginUrl(),
    [IPC.onboardingClaudeLoginCode]: (code: string) => svc.claudeLoginCode(code),
    [IPC.onboardingDeviceStart]: (provider: unknown) => svc.deviceStart(String(provider ?? '')),
    [IPC.onboardingDevicePoll]: (provider: unknown, sessionId: unknown) => svc.devicePoll(String(provider ?? ''), String(sessionId ?? '')),
    [IPC.onboardingDeviceCancel]: (sessionId: unknown) => svc.deviceCancel(String(sessionId ?? '')),
    [IPC.onboardingUseSubscription]: (provider: unknown) => svc.useSubscription(String(provider ?? '')),
    [IPC.onboardingUseLocal]: (choice: unknown) => codeOnly(() => svc.useLocal(choiceOf(choice))),
    [IPC.onboardingFirstTask]: async (text: unknown) => {
      if (typeof text !== 'string') throw new LocalizedError('onboarding.firstTaskFailed')
      return svc.sendFirstTask(text)
    },
    [IPC.onboardingRestart]: () => svc.restart(),
    [IPC.onboardingCancel]: () => svc.cancel()
  }
}
