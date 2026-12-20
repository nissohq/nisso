import fs from 'node:fs'
import { join } from 'node:path'
import { SYNC_PROTOCOL, type SkewReason } from '../../shared/sync'
import { HubSkew, HubUnreachable, type HubClient } from './client'
import { SYNC_DIR } from './hub-store'

/**
 * Both machines run their own engine gateway all the time: it ticks the scheduler and serves the API the app uses
 * (spec 2026-12-18). Nothing here starts, stops or gates it. What is left of the old per-platform ownership (spec
 * 2026-12-12 §8, removed with the messaging channels) is the owner's selected machine: which machine the switcher
 * shows. It moves nothing. The cron sync reads it only once per job that has no home yet (a doc from a machine not
 * updated, a job from before the update): the selected machine gives it one.
 */

/** The hub as this machine reaches it: over HTTP from the Mac, in process on the VPS. */
export interface SelectionHub {
  /** The owner's selected machine (the switcher). */
  active(): Promise<{ machine: string; epoch: number } | null>
  setActive(machine: string): Promise<number>
}

/**
 * The file keeps its old name: an older Nisso's copy also holds platform owners (`owners`, `forced`) and an offline
 * switch back (`forcedActive`), read by nothing: a switch made offline is not set on the hub later.
 */
export const SELECTION_FILE = 'gateway-owners.json'

export interface SelectionCache {
  at: number
  /** The selected machine at the last contact. */
  active: string | null
  activeEpoch: number | null
  /**
   * The hub's sync protocol when it was older than this machine's at the last hello (the Mac updated first); null: the
   * same. Kept over restarts and while the hub cannot be reached: the cron gate follows the old rule until a hello says
   * otherwise.
   */
  hubProtocol?: number | null
}

const EMPTY: SelectionCache = { at: 0, active: null, activeEpoch: null }

export function readSelection(syncDir: string): SelectionCache {
  try {
    const c = JSON.parse(fs.readFileSync(join(syncDir, SELECTION_FILE), 'utf8')) as Partial<SelectionCache> | null
    if (!c || typeof c !== 'object') return { ...EMPTY }
    return {
      at: typeof c.at === 'number' ? c.at : 0,
      active: typeof c.active === 'string' ? c.active : null,
      activeEpoch: typeof c.activeEpoch === 'number' ? c.activeEpoch : null,
      ...(typeof c.hubProtocol === 'number' ? { hubProtocol: c.hubProtocol } : {})
    }
  } catch {
    return { ...EMPTY }
  }
}

export function writeSelection(syncDir: string, c: SelectionCache): void {
  fs.mkdirSync(syncDir, { recursive: true, mode: 0o700 })
  const file = join(syncDir, SELECTION_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ at: c.at, active: c.active, activeEpoch: c.activeEpoch, ...(c.hubProtocol != null ? { hubProtocol: c.hubProtocol } : {}) }), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export interface SelectionSyncState {
  reachable: boolean
  skew: SkewReason
  lastError: string | null
}

/**
 * One machine's look at the hub (both machines run it; the VPS against its in-process hub): the version check (§12)
 * and the selected machine, remembered for the cron sync and the switcher.
 */
export function selectionSync(o: { dataDir: string; self: string; hub: SelectionHub | HubClient; log?: (m: string) => void }) {
  const syncDir = join(o.dataDir, SYNC_DIR)
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  let state: SelectionSyncState = { reachable: false, skew: null, lastError: null }
  const isClient = (h: SelectionHub | HubClient): h is HubClient => 'hello' in h

  async function pass(): Promise<SelectionSyncState> {
    try {
      if (isClient(o.hub)) {
        const hi = await o.hub.hello()
        // An older hub (the Mac updated first): remembered, the selection stays the one of the last contact.
        const older = hi.skew === 'protocol' && typeof hi.version?.protocol === 'number' && hi.version.protocol < SYNC_PROTOCOL ? hi.version.protocol : null
        const c = readSelection(syncDir)
        if ((c.hubProtocol ?? null) !== older) writeSelection(syncDir, { ...c, hubProtocol: older })
        if (hi.skew) throw new HubSkew(hi.skew, hi.version)
      }
      const sel = await o.hub.active()
      writeSelection(syncDir, { at: Date.now(), active: sel?.machine ?? null, activeEpoch: sel?.epoch ?? null })
      state = { reachable: true, skew: null, lastError: null }
    } catch (e) {
      const skew = e instanceof HubSkew ? e.skew : null
      state = { reachable: !(e instanceof HubUnreachable), skew, lastError: e instanceof Error ? e.message : String(e) }
      if (!(e instanceof HubUnreachable) && !skew) log(`sync pass failed: ${state.lastError}`)
    }
    return state
  }

  return {
    pass,
    state: () => state,
    /** The selected machine at the last contact, with its epoch (null: never set). */
    selection: (): { machine: string | null; epoch: number | null } => {
      const c = readSelection(syncDir)
      return { machine: c.active, epoch: c.activeEpoch }
    },
    /** The selected machine at the last contact. */
    active: (): string | null => readSelection(syncDir).active,
    /** The hub spoke an older sync protocol at the last hello (kept while it cannot be reached): the old cron rule. */
    hubOlder: (): boolean => readSelection(syncDir).hubProtocol != null,
    /**
     * The switcher picked one of the owner's machines: it only picks what is shown, nothing moves with it. Set on the
     * hub when it answers; with the hub unreachable nothing is recorded (the screen changes all the same, and a pick
     * made offline is not set on the hub later). Other errors (version skew) are not the switch's: it is made anyway.
     */
    async switchTo(to: string): Promise<'moved'> {
      try {
        await o.hub.setActive(to)
        await pass()
      } catch (e) {
        if (!(e instanceof HubUnreachable)) log(`switch not recorded: ${e instanceof Error ? e.message : String(e)}`)
      }
      return 'moved'
    }
  }
}

export type SelectionSync = ReturnType<typeof selectionSync>
