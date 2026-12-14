// Test data of the sharing screens.
import type { GuestView, JoinRequest, ShareView, SharingOverview, SharingSource } from '../../../shared/sharing-host'
import type { ShareRules } from '../../../shared/sharing'

export const RULES: ShareRules = { memory: 'shared', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50 }

export const overview = (over: Partial<SharingOverview> = {}): SharingOverview => ({ on: true, problem: null, address: 'https://anna-mac.example.ts.net:19100', guests: [], requests: [], invites: [], ...over })

export const source = (over: Partial<SharingSource> = {}): SharingSource => ({ profile: 'nim', name: 'Nim', mcp: ['crm', 'mail'], memoryShareable: true, cannot: null, ...over })

export const guest = (over: Partial<GuestView> = {}): GuestView => ({
  id: 'g1',
  name: 'Ben',
  device: 'Ben iMac',
  login: 'ben@example.com',
  state: 'active',
  connected: true,
  lastSeenAt: null,
  expiresAt: null,
  createdAt: 1,
  shares: [share()],
  notStopped: false,
  ...over
})

export function share(over: Partial<ShareView> = {}): ShareView {
  return { ...RULES, id: 's1', guestId: 'g1', sourceProfile: 'nim', profile: 'share-0123456789abcdef', revision: 1, state: 'ready', reason: null, botName: 'Nim', usedToday: 0, ...over }
}

export const request = (over: Partial<JoinRequest> = {}): JoinRequest => ({ id: 'r1', guestName: 'Anna', device: 'Anna MacBook Air', login: 'anna@example.com', number: '048291', bots: ['Nim', 'Tess'], at: Date.now() - 3 * 60_000, accessUntil: null, ...over })
