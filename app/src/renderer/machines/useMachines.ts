import { isRemote, parseRemote, type ConnectionView } from '../../shared/sharing-guest'
import { usePane } from '../pane/store'
import { useNav } from '../shell/Nav'
import { useGuestConnections } from '../guest/useGuest'
import { homeWhere, useHomeView, type HomeView } from './store'

/** One row of the switcher. `guest:<connection id>` for a host this machine joined as a guest. */
export type MachineId = 'mac' | 'vps' | `guest:${string}`

/** ok: green; down: the amber/red of "unavailable"; dim: grey (idle, checking, a host that is not live). */
export type Tone = 'ok' | 'down' | 'dim'

/**
 * The machine on screen. A lent bot's page or conversation is the host's machine (the guest view of sharing); in
 * shared mode the VPS while its window is shown (spec 2026-12-12 §10); with an old one-home state and the home on the
 * VPS this Mac is the VPS's window; anything else is this Mac.
 */
export function useCurrentMachine(): MachineId {
  const pane = usePane()
  const nav = useNav()
  const home = useHomeView()
  const host = remoteHostOnScreen(pane, nav)
  if (host) return `guest:${host}`
  if (home.shared) return home.vpsShown ? 'vps' : 'mac'
  return homeWhere(home) === 'vps' ? 'vps' : 'mac'
}

/** The connection whose lent bot is on screen, or null (the same test as App's `lentShown`). */
export function remoteHostOnScreen(pane: ReturnType<typeof usePane>, nav: { route: string; bot?: string }): string | null {
  const active = pane.tabs.find((t) => t.id === pane.active) ?? null
  const profile = active ? (active.kind === 'chat' ? active.profile : null) : pane.page && nav.route === 'bots' ? (nav.bot ?? null) : null
  return profile && isRemote(profile) ? (parseRemote(profile)?.connection ?? null) : null
}

export type JoinedHost = Pick<ConnectionView, 'id' | 'hostName' | 'state'> & { bots: number; firstBot: string | null }

/** The hosts shown in "Where I joined": every one that let this machine in (or did and ended); not those still asked. */
export function useJoinedHosts(): JoinedHost[] {
  const { list } = useGuestConnections()
  const { joined } = useHomeView()
  if (joined) return joined.map((h) => ({ id: h.id, hostName: h.hostName, state: h.state as ConnectionView['state'], bots: h.bots, firstBot: null }))
  return list.filter((c) => c.state !== 'joining').map((c) => ({ id: c.id, hostName: c.hostName, state: c.state, bots: c.bots.length, firstBot: c.bots[0]?.share ?? null }))
}

export type { HomeView }
