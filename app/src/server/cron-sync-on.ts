import { join } from 'node:path'
import { readHomeState } from '../core/homebase/state'
import { hubKey } from '../core/sync/pair'
import { homeMode } from '../shared/homebase'
import { serverHost } from './host'

/**
 * Does this VPS run the cron sync with a Mac (as `hubSide` runs it: shared mode and a sync key that opens)? The gateway's
 * start step and the brain's backstop ask the same: a sync side that failed to set up does not make it false (N-R8).
 */
export function cronSyncOn(dataDir: string): boolean {
  return homeMode(readHomeState(join(dataDir, 'homebase'))) === 'shared' && hubKey(dataDir, serverHost(dataDir).secretBox) !== null
}
