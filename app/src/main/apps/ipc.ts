import { IPC } from '../../shared/ipc'
import type { AppsService } from './service'
import { LocalizedError } from '../../shared/i18n/errors'

type Handler = (...args: never[]) => unknown

const slugOf = (v: unknown): string => (typeof v === 'string' ? v : '')
const versionOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined)

/** IPC handlers of the published-apps page (all `denied` for the phone, see shared/remote.ts). Empty without the service. */
export function appsHandlers(apps: AppsService | undefined): Record<string, Handler> {
  if (!apps) return {}
  return {
    [IPC.appsOpen]: ((slug: unknown, version?: unknown) => apps.open(slugOf(slug), versionOf(version))) as Handler,
    [IPC.appsList]: (() => apps.views()) as Handler,
    [IPC.appsRename]: ((slug: unknown, title: unknown) => {
      apps.store.rename(slugOf(slug), typeof title === 'string' ? title : '')
    }) as Handler,
    [IPC.appsRemove]: ((slug: unknown) => apps.removeApp(slugOf(slug))) as Handler,
    [IPC.appsSetVersion]: ((slug: unknown, n: unknown) => {
      const v = versionOf(n)
      if (v === undefined) throw new LocalizedError('apps.noVersion')
      apps.store.setCurrent(slugOf(slug), v)
    }) as Handler,
    [IPC.appsServerStatus]: (() => apps.serverStatus()) as Handler,
    [IPC.appsServerRetry]: (() => apps.retryServer()) as Handler,
    [IPC.appsInstall]: ((slug: unknown) => apps.installDesktop(slugOf(slug))) as Handler,
    [IPC.appsUninstall]: ((slug: unknown) => apps.uninstallDesktop(slugOf(slug))) as Handler,
    [IPC.appsReveal]: ((slug: unknown) => apps.revealDesktop(slugOf(slug))) as Handler,
    [IPC.appsLegacyLaunchers]: (() => apps.legacyLaunchers()) as Handler,
    [IPC.appsRelaunchers]: (() => apps.relaunchers()) as Handler
  }
}
