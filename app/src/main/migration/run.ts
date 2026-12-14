// At start (29): the first `await` in whenReady, before the engine reads prefs. A renamed app copies the legacy
// userData once; while the old app still runs it asks the user to quit it (Cmd+Q) and waits. Dev builds and today's
// (legacy) identity do nothing.
import path from 'node:path'
import { LEGACY_IDENTITY, isRenamed } from '../../shared/identity'
import { needsMigration, type migrateUserData } from './copy'
import { OLD_APP_PORTS, isPidAlive, portBusy, type oldAppRunning } from './old-app'

export interface MigrationAtStartDeps {
  packaged: boolean
  /** Electron's appData (`~/Library/Application Support`). */
  appData: string
  /** This app's userData. */
  newDir: string
  ask: (kind: 'quitOld') => Promise<'retry' | 'quit'>
  /** Shows why the take-over failed (a native error box with `migrationErrorText`). */
  error: (e: unknown) => void
  quit(): void
  check: typeof oldAppRunning
  migrate: typeof migrateUserData
  /** Tests only; default `isRenamed`. */
  renamed?: boolean
}

export async function runMigrationAtStart(d: MigrationAtStartDeps): Promise<'none' | 'migrated' | 'quit'> {
  if (!d.packaged) return 'none'
  const oldDir = path.join(d.appData, LEGACY_IDENTITY.name)
  // Fails closed: any error below (check, dialog, copy) shows its reason and quits. Never start on an empty userData:
  // prefs would be written fresh, the wizard would show, and the next start would not migrate any more. The other
  // option, running on the old folder, would let two identities write the same data; quitting keeps the old folder
  // untouched, and the next start redoes the copy (the in-progress marker stays).
  try {
    if (!needsMigration({ oldDir, newDir: d.newDir, renamed: d.renamed ?? isRenamed })) return 'none'
    while (await d.check({ oldDir, isPidAlive, portBusy, ports: OLD_APP_PORTS })) {
      if ((await d.ask('quitOld')) === 'quit') {
        d.quit()
        return 'quit'
      }
    }
    d.migrate({ oldDir, newDir: d.newDir })
    return 'migrated'
  } catch (e) {
    console.error('userData migration failed:', e instanceof Error ? e.message : e)
    try {
      d.error(e)
    } catch {
      /* the quit below still happens */
    }
    d.quit()
    return 'quit'
  }
}

type T = (key: string, options?: Record<string, unknown>) => string

/** The error box text: a full disk by name, anything else by its code or message. */
export function migrationErrorText(e: unknown, t: T): string {
  const err = e as NodeJS.ErrnoException | undefined
  const reason = err?.code === 'ENOSPC' ? t('errors.migration.diskFull') : String(err?.code ?? (err instanceof Error ? err.message : e))
  return t('errors.migration.copyFailed', { reason })
}

/** userData dirs the file viewers never open: this app's, and after a rename the legacy one (tokens, MCP secrets). */
export function protectedUserDataDirs(appData: string, userData: string, renamed: boolean = isRenamed): string[] {
  const legacy = path.join(appData, LEGACY_IDENTITY.name)
  return renamed && path.resolve(legacy) !== path.resolve(userData) ? [userData, legacy] : [userData]
}
