import type { InboxItem } from '../../shared/inbox'
import type { InboxStore } from '../../main/inbox/store'
import { tMain } from '../../main/i18n'

/** The homebase inbox items, one per key (raised and cleared like the engine's `engine:degraded`). */
export const HOMEBASE_ITEM_KEY = {
  conflict: 'homebase:conflict',
  resting: 'homebase:resting',
  macOffline: 'homebase:macOffline',
  peerUnchecked: 'homebase:peerUnchecked',
  /** Spec 2026-12-12 §8 layer 3: a messaging bot this machine owns is polled by a program that is not Nisso. */
  gatewayOther: 'homebase:gatewayOther',
  /** §12: the two Nissos may not sync (protocol or engine version). */
  syncSkew: 'homebase:syncSkew',
  /** §12: this machine's clock is more than 10 minutes off the VPS's. */
  clockSkew: 'homebase:clockSkew',
  /** §7.5: the two machines use a different memory; memory rows do not travel. */
  memoryDiffers: 'homebase:memoryDiffers',
  /** Spec https pairing §7.6: the VPS's certificate has under 48 h left (it is not renewing). */
  certFailing: 'homebase:certFailing',
  /** §8.3: the VPS refused this Mac's key (it was removed from the VPS). */
  macRevoked: 'homebase:macRevoked'
} as const
export type HomebaseItem = keyof typeof HOMEBASE_ITEM_KEY

const TITLE_KEY: Record<HomebaseItem, string> = {
  conflict: 'homebase.conflict.title',
  resting: 'homebase.resting.title',
  macOffline: 'homebase.macOffline.title',
  peerUnchecked: 'homebase.peerUnchecked.title',
  gatewayOther: 'homebase.gatewayOther.title',
  syncSkew: 'homebase.syncSkew.title',
  clockSkew: 'homebase.clockSkew.title',
  memoryDiffers: 'homebase.memoryDiffers.title',
  certFailing: 'homebase.certFailing.title',
  macRevoked: 'homebase.macRevoked.title'
}
const SUMMARY_KEY: Partial<Record<HomebaseItem, string>> = {
  conflict: 'homebase.conflict.summary',
  resting: 'homebase.resting.summary',
  macOffline: 'homebase.macOffline.summary',
  peerUnchecked: 'homebase.peerUnchecked.summary',
  gatewayOther: 'homebase.gatewayOther.summary',
  syncSkew: 'homebase.syncSkew.summary',
  clockSkew: 'homebase.clockSkew.summary',
  memoryDiffers: 'homebase.memoryDiffers.summary',
  certFailing: 'homebase.certFailing.summary',
  macRevoked: 'homebase.macRevoked.summary'
}

type InboxLike = Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>

/** Raises the item once; true when it is new (a second raise keeps the first one and writes nothing). */
export function raiseHomebaseItem(inbox: InboxLike, which: HomebaseItem, nowS = Math.floor(Date.now() / 1000)): boolean {
  const key = HOMEBASE_ITEM_KEY[which]
  if (inbox.items().some((i) => i.key === key)) return false
  const titleKey = TITLE_KEY[which]
  const summaryKey = SUMMARY_KEY[which]
  const item: InboxItem = {
    key,
    kind: 'homebase',
    title: tMain(titleKey, { lng: 'en' }),
    titleKey,
    ...(summaryKey ? { summary: tMain(summaryKey, { lng: 'en' }), summaryKey } : {}),
    who: 'homebase',
    at: nowS
  }
  return inbox.upsertExternal(item)
}

/** Clears the item; nothing is written when it is not there. */
export function clearHomebaseItem(inbox: InboxLike, which: HomebaseItem): void {
  const key = HOMEBASE_ITEM_KEY[which]
  if (inbox.items().some((i) => i.key === key)) inbox.resolve(key)
}

/** The start gate's conflict item follows the plan: raised on conflict, cleared (when present) otherwise. */
export function syncConflictItem(inbox: InboxLike, conflict: boolean, nowS?: number): void {
  if (conflict) raiseHomebaseItem(inbox, 'conflict', nowS)
  else clearHomebaseItem(inbox, 'conflict')
}

/** Spec 2026-12-12 §5.4, §5.6, §12: the config sync's items, one per bot (and per file for a paused loop). */
export type SyncItem = 'configConflict' | 'projectConflict' | 'syncLoop' | 'botDeleted' | 'tooBig' | 'cronRefused'
const SYNC_ITEM_KEYS: Record<SyncItem, [string, string]> = {
  configConflict: ['homebase.configConflict.title', 'homebase.configConflict.summary'],
  projectConflict: ['homebase.projectConflict.title', 'homebase.projectConflict.summary'],
  syncLoop: ['homebase.syncLoop.title', 'homebase.syncLoop.summary'],
  botDeleted: ['homebase.botDeleted.title', 'homebase.botDeleted.summary'],
  tooBig: ['homebase.tooBig.title', 'homebase.tooBig.summary'],
  cronRefused: ['homebase.cronRefused.title', 'homebase.cronRefused.summary']
}
/** §5.6 Own decision: one conflict item per bot (or project) per hour. */
export const CONFLICT_ITEM_EVERY_S = 3600

export function raiseSyncItem(inbox: InboxLike, which: SyncItem, id: string, params: Record<string, string | number>, nowS = Math.floor(Date.now() / 1000)): boolean {
  const key = `sync:${which}:${id}`
  const old = inbox.items().find((i) => i.key === key)
  if (old && (!which.endsWith('Conflict') || nowS - old.at < CONFLICT_ITEM_EVERY_S)) return false
  const [titleKey, summaryKey] = SYNC_ITEM_KEYS[which]
  return inbox.upsertExternal({
    key,
    kind: 'homebase',
    title: tMain(titleKey, { lng: 'en', ...params }),
    titleKey,
    titleParams: params,
    summary: tMain(summaryKey, { lng: 'en', ...params }),
    summaryKey,
    summaryParams: params,
    who: 'homebase',
    at: nowS
  })
}

/** Clears a sync item; nothing is written when it is not there. */
export function clearSyncItem(inbox: InboxLike, which: SyncItem, id: string): void {
  const key = `sync:${which}:${id}`
  if (inbox.items().some((i) => i.key === key)) inbox.resolve(key)
}
