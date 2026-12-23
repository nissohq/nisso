import { join } from 'node:path'
import { AppsService } from '../main/apps/service'
import { currentDocumentRoots } from '../main/prefs'
import { StateFile } from '../main/state-file'
import type { InboxStore } from '../main/inbox/store'

/**
 * The published apps on a server: the same store and pages as on the Mac, without its windows, its app bundles and its
 * pictures. They open through the bridge, by ticket.
 */
export function serverApps(o: { dataDir: string; engineHome: string; inbox: Pick<InboxStore, 'upsertExternal'> }): AppsService {
  return new AppsService({
    dir: join(o.dataDir, 'published-apps'),
    file: new StateFile(join(o.dataDir, 'published-apps.json')),
    engineHome: o.engineHome,
    inbox: o.inbox,
    documentRoots: currentDocumentRoots,
    // Asked by the bridge only, so any port does.
    port0: true,
    localLinks: false,
    createWindow: () => {
      throw new Error('no windows on a server')
    },
    openExternal: () => undefined,
    desktop: { appsDir: '', find: () => null, install: async () => '', uninstall: async () => false, isInstalled: () => false, reveal: () => false, legacySlugs: () => [] }
  })
}
