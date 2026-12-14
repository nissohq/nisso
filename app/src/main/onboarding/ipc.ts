import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { AdvancePayload, ProviderChoices } from '../../shared/onboarding'
import type { OnboardingService } from './service'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handlers = Record<string, (...args: any[]) => any>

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
      try {
        return await svc.saveKey(provider, key)
      } catch (e) {
        throw new LocalizedError(decodeError(e)?.code ?? 'onboarding.keySaveFailed')
      }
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
    [IPC.onboardingFirstTask]: async (text: unknown) => {
      if (typeof text !== 'string') throw new LocalizedError('onboarding.firstTaskFailed')
      return svc.sendFirstTask(text)
    },
    [IPC.onboardingRestart]: () => svc.restart(),
    [IPC.onboardingCancel]: () => svc.cancel()
  }
}
