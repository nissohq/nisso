import { dirname, join } from 'node:path'
import { IDENTITY } from '../shared/identity'
import { APP_NAMES } from '../shared/coexist'
import { appEnv } from './app-env'
import { setStagingDir, STAGING_DIR } from './chat/staging'

/** Dev builds keep their own userData (tokens, inbox state, prefs) apart from the packaged app. */
export const DEV_USER_DATA_DIR = APP_NAMES.devUserData

/** Dev only: NISSO_DEV_SLOT=n runs a separate dev instance (own userData `nisso-dev-n`, ports shifted by n*10). */
export function devSlot(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(appEnv('DEV_SLOT', env))
  return Number.isInteger(n) && n > 0 && n < 50 ? n : 0
}

export interface AppLike {
  isPackaged: boolean
  getPath(name: 'appData'): string
  setPath(name: 'userData', path: string): void
  requestSingleInstanceLock(): boolean
  quit(): void
  on(event: 'second-instance', cb: (e?: unknown, argv?: string[]) => void): unknown
}

/**
 * Call at module load, before anything reads userData. Returns false if another instance
 * already runs (this one quits); otherwise a second launch calls `onSecondInstance`.
 */
export function configureAppInstance(app: AppLike, onSecondInstance: (argv: string[]) => void): boolean {
  // Packaged: an explicit `appData/<IDENTITY.name>`, so the folder never depends on which package.json field Electron reads.
  const dir = app.isPackaged ? IDENTITY.name : devSlot() ? `${DEV_USER_DATA_DIR}-${devSlot()}` : DEV_USER_DATA_DIR
  app.setPath('userData', join(app.getPath('appData'), dir))
  // Of its own too: whoever starts deletes the unfinished uploads that are there.
  if (!app.isPackaged) setStagingDir(join(dirname(STAGING_DIR), `${dir}-uploads`))
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return false
  }
  app.on('second-instance', (_e, argv) => onSecondInstance(argv ?? []))
  return true
}
