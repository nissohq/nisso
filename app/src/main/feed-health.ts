import type { FeedHealth } from '../shared/ipc'

export type { FeedHealth }

/** Not live for this long -> 'down' (the renderer shows a muted notice). */
export const FEED_DOWN_AFTER_MS = 60_000

/**
 * Aggregated notification-feed health.
 * - live: the board list is loaded, no board is still seeding and every added board's socket is open;
 * - connecting: otherwise, for less than FEED_DOWN_AFTER_MS;
 * - down: not live for FEED_DOWN_AFTER_MS or more.
 */
export function feedHealth(i: { pending: boolean; feedLive: boolean; notLiveForMs: number }): FeedHealth {
  if (!i.pending && i.feedLive) return 'live'
  return i.notLiveForMs >= FEED_DOWN_AFTER_MS ? 'down' : 'connecting'
}
