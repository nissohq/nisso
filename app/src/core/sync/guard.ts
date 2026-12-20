import { LocalizedError } from '../../shared/i18n/errors'

/**
 * §5.4: a bot renamed on this machine's screens travels as one rename (never delete + create), so the config sync
 * must hear of it. The machine's sync sets the listener; without one (a Mac-only user) nothing listens.
 */
type Renamed = (from: string, to: string) => void

let renamed: Renamed | null = null

export function setBotRenamedListener(l: Renamed | null): void {
  renamed = l
}

export function tellBotRenamed(from: string, to: string): void {
  if (!from || !to || from === to) return
  renamed?.(from, to)
  botRenamed(from, to)
}

/**
 * What this machine keeps under a bot's name (its projects' links) follows every rename and deletion, also those that
 * arrive from the other machine. It is told after the fact, so its trouble must not fail the rename.
 */
interface BotWatcher {
  renamed(from: string, to: string): void
  deleted(bot: string): void
}

let watcher: BotWatcher | null = null

export function setBotWatcher(w: BotWatcher | null): void {
  watcher = w
}

const tell = (f: () => void): void => {
  try {
    f()
  } catch (e) {
    console.warn('Following a bot change failed:', e instanceof Error ? e.message : e)
  }
}

export const botRenamed = (from: string, to: string): void => tell(() => watcher?.renamed(from, to))
export const botDeleted = (bot: string): void => tell(() => watcher?.deleted(bot))

/**
 * Phase 3: the cron screens. A job whose home is the other machine is held paused here by the sync; that pause is never
 * shown as the owner's, and the owner's own pause or resume here is kept as theirs (it travels with the job). Every job
 * with a home says where it runs.
 */
interface CronHook {
  elsewhere(profile: string, id: string): { on: 'mac' | 'vps'; paused: boolean } | null
  /** The job's home; null: none yet (a job from a machine not updated). */
  homeOf(profile: string, id: string): 'mac' | 'vps' | null
  /** The job is on its way to its new home (a move not taken over yet). */
  moving?(profile: string, id: string): boolean
  ownerPause(profile: string, id: string, paused: boolean): boolean
  /** The owner moves the job to the other machine (task 8); throws `cron.move.same` when it is there already. */
  move(profile: string, id: string, to: 'mac' | 'vps'): Promise<void>
  /** A missed run (spec 2026-12-18 decision 3), by the job's uid: run here once; the job stays held for its home. */
  runHere(profile: string, uid: string): Promise<void>
  /** A missed run, by the job's uid: the job moves to this machine. */
  moveHere(profile: string, uid: string): Promise<void>
}

let cronHook: CronHook | null = null

export function setCronHook(h: CronHook | null): void {
  cronHook = h
}

export const cronElsewhere = (profile: string, id: string): { on: 'mac' | 'vps'; paused: boolean } | null => cronHook?.elsewhere(profile || 'default', id) ?? null

/** Where the job runs (its home); null without a paired machine or before it has one. */
export const cronHome = (profile: string, id: string): 'mac' | 'vps' | null => cronHook?.homeOf(profile || 'default', id) ?? null

/** A move of this job is not taken over yet; false without a paired machine. */
export const cronMoving = (profile: string, id: string): boolean => cronHook?.moving?.(profile || 'default', id) ?? false

/** Moves a job to the other machine; without a paired one (no sync here) it is refused with `cron.move.unpaired`. */
export async function cronMove(profile: string, id: string, to: 'mac' | 'vps'): Promise<void> {
  if (!cronHook) throw new LocalizedError('cron.move.unpaired')
  await cronHook.move(profile || 'default', id, to)
}

/** True when the sync took the owner's pause or resume (nothing to tell the engine). */
export const cronOwnerPause = (profile: string, id: string, paused: boolean): boolean => cronHook?.ownerPause(profile || 'default', id, paused) ?? false

/**
 * The inbox's two buttons for a missed run (decision 3). By the job's uid, not through the cron screens: a job this machine
 * could not hold has no id here (the engine would answer 404). Without a paired machine: `cron.move.unpaired`.
 */
export async function cronRunHere(profile: string, uid: string): Promise<void> {
  if (!cronHook) throw new LocalizedError('cron.move.unpaired')
  await cronHook.runHere(profile || 'default', uid)
}

export async function cronMoveHere(profile: string, uid: string): Promise<void> {
  if (!cronHook) throw new LocalizedError('cron.move.unpaired')
  await cronHook.moveHere(profile || 'default', uid)
}
