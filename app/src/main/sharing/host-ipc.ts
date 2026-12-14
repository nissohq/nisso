import type { Handlers } from '../../core/remote-handlers'
import { LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { SHARING_HOST_METHODS, type SharingHostApi } from '../../shared/sharing-host'
import type { Services } from '../services'

export interface SharingHostDeps {
  services: Services
  userData: string
  /** To this machine's windows only, never to the phone. */
  send(channel: string, ...args: unknown[]): void
  /** A folder picker; null when cancelled. */
  pickFolder(): Promise<string | null>
}

/** The SharingHostApi. Made once, when the app starts, and only where sharing is available. */
export function sharingHostHandlers(d: SharingHostDeps): Handlers {
  const host = d.services.sharingHost
  if (!host) return Object.fromEntries(SHARING_HOST_METHODS.map((m) => [IPC[m], async () => Promise.reject(new LocalizedError('sharing.unavailable'))]))
  host.onChange((o) => d.send(IPC.sharingChanged, o))
  const of = (m: keyof SharingHostApi) => (m === 'sharingPickFolder' ? d.pickFolder : (host[m] as (...a: unknown[]) => unknown).bind(host))
  return Object.fromEntries(SHARING_HOST_METHODS.map((m) => {
    const run = of(m) as (...a: unknown[]) => unknown
    return [IPC[m], async (...args: unknown[]) => {
      // Not on a machine that is not the home: nothing would take back what is published there.
      if (!host.isStarted()) throw new LocalizedError('sharing.notHome')
      return run(...args)
    }]
  }))
}
