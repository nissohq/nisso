import type { GuestView } from '../../../shared/sharing-host'

const STATE_KEY: Record<'online' | 'offline' | Exclude<GuestView['state'], 'active'>, string> = {
  online: 'sharing.state.online',
  offline: 'sharing.state.offline',
  suspended: 'sharing.state.suspended',
  expired: 'sharing.state.expired',
  ending: 'sharing.state.ending'
}

/** What a guest's state is called. */
export const stateKey = (g: GuestView): string => STATE_KEY[g.state === 'active' ? (g.connected ? 'online' : 'offline') : g.state]
export const stateTone = (g: GuestView): 'ok' | 'warn' | 'dim' => (g.state !== 'active' ? 'warn' : g.connected ? 'ok' : 'dim')

/** How they come in. */
export const wayKey = (x: { door?: 'public' | 'tailnet' }): string => (x.door === 'public' ? 'sharing.way.public' : 'sharing.way.tailnet')
