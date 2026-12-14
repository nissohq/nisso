import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The bot screens' guard (spec 2026-12-12 §8): switching a messaging platform on here while the other machine owns it
 * would make two pollers. The machine's gateway loop sets the lookup; without one (a Mac-only user) nothing is refused.
 */
type Lookup = (profile: string, platform: string) => 'mac' | 'vps' | null

let lookup: Lookup | null = null

export function setGatewayGuard(l: Lookup | null): void {
  lookup = l
}

/** Throws `sync.gatewayElsewhere` when another machine owns the platform for this bot. */
export function assertGatewayHere(profile: string, platform: string): void {
  const elsewhere = lookup?.(profile || 'default', platform) ?? null
  if (elsewhere) throw new LocalizedError('sync.gatewayElsewhere', { machine: elsewhere })
}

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
  if (from && to && from !== to) renamed?.(from, to)
}

/**
 * Phase 3: the cron screens on the machine that is not selected. Its jobs are held paused by the sync; that pause is
 * never shown as the owner's, and the owner's own pause or resume there is kept as theirs (it travels with the job).
 */
interface CronHook {
  elsewhere(profile: string, id: string): { on: 'mac' | 'vps'; paused: boolean } | null
  ownerPause(profile: string, id: string, paused: boolean): boolean
}

let cronHook: CronHook | null = null

export function setCronHook(h: CronHook | null): void {
  cronHook = h
}

export const cronElsewhere = (profile: string, id: string): { on: 'mac' | 'vps'; paused: boolean } | null => cronHook?.elsewhere(profile || 'default', id) ?? null

/** True when the sync took the owner's pause or resume (nothing to tell the engine). */
export const cronOwnerPause = (profile: string, id: string, paused: boolean): boolean => cronHook?.ownerPause(profile || 'default', id, paused) ?? false
