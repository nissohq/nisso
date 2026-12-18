// The host's main process and its screens: the guests, and the bots lent to them. Shared: no Node imports.
import type { Share, ShareRules } from './sharing'
import type { DoorName } from './sharing-protocol'

/** `unpublish`: sharing is off, but its address on the tailnet could not be taken back yet. `otherAccount`: one is left
 * under another Tailscale account. Both come with a `text` to show. */
export type SharingProblem = 'external' | 'macosOld' | 'engineOld' | 'noTailscale' | 'tailscaleOff' | 'serve' | 'broken' | 'unpublish' | 'otherAccount'

export interface ShareView extends Share {
  botName: string
  usedToday: number
}

export interface GuestView {
  id: string
  name: string
  device: string
  /** Their Tailscale account; of one who comes in by the public door, nothing to show. */
  login: string
  /** Absent: over Tailscale. */
  door?: DoorName
  state: 'active' | 'suspended' | 'expired' | 'ending'
  connected: boolean
  lastSeenAt: number | null
  expiresAt: number | null
  createdAt: number
  shares: ShareView[]
  /** Something of theirs could not be stopped. */
  notStopped: boolean
}

export interface JoinRequest {
  id: string
  guestName: string
  device: string
  login: string
  door?: DoorName
  number: string
  /** What the invite lends. */
  bots: string[]
  at: number
  /** Until when they will have access, once approved; null: until it is taken back. */
  accessUntil: number | null
}

export interface InviteView {
  id: string
  guestName: string
  expiresAt: number
  bots: string[]
  door?: DoorName
}

/**
 * Why nobody can come in by the public door. `link`: where Tailscale lets it be allowed. `text`: what went wrong. `reserved`:
 * those of the `ports` that the app's other door has, or keeps.
 */
export type DoorProblem = 'noTailscale' | 'tailscaleOff' | 'notAllowed' | 'noCerts' | 'noFreePort' | 'portTaken' | 'failed' | 'timeout'
export interface DoorView {
  /** It is open only while somebody may come in by it. `opening`: until it was reached from outside. */
  state: 'closed' | 'opening' | 'open' | 'failed'
  address: string | null
  problem: { code: DoorProblem; text?: string; link?: string; ports?: number[]; reserved?: number[] } | null
}

export interface SharingOverview {
  on: boolean
  problem: { code: SharingProblem; text?: string } | null
  /** Another one, to be shown beside `problem`. */
  also?: { code: SharingProblem; text?: string }
  address: string | null
  guests: GuestView[]
  requests: JoinRequest[]
  invites: InviteView[]
  /** The door from the internet; absent where there is none. `address` and `problem` above are of the one on the tailnet. */
  door?: DoorView
  /** The list of guests cannot be read: what is above is not `none`, and `on` is what it last was. */
  unreadable?: true
}

/** A share that ended, and what its guest had taught the bot is still there. */
export interface EndedShare {
  share: string
  botName: string
  guestName: string
  endedAt: number
  /** How many; null when that cannot be read. */
  memories: number | null
}

export interface SharingSource {
  profile: string
  name: string
  mcp: string[]
  memoryShareable: boolean
  /** Error code. */
  cannot: string | null
}

export interface SharingLogRow {
  at: number
  share: string | null
  kind: 'join' | 'refused' | 'tool' | 'approval' | 'rules' | 'suspend' | 'resume' | 'revoke' | 'limit' | 'start' | 'end' | 'expiry'
  /** `start`, `end`: the bot. `expiry`: until when now, in ms, or empty. */
  detail: string
  /** Not a row of its own: how many more `tool` rows of that day were left out. */
  dropped?: number
}

export interface GuestMemory {
  id: string
  text: string
  date: string | null
  kind: 'memory' | 'log'
}

export interface InviteAsk {
  guestName: string
  accessUntil: number | null
  shares: { sourceProfile: string; rules: ShareRules }[]
}

/** The push is `sharingChanged` (a SharingOverview). */
export interface SharingHostApi {
  sharingGet(): Promise<SharingOverview>
  sharingSetOn(on: boolean): Promise<SharingOverview>
  sharingSources(): Promise<SharingSource[]>
  sharingPickFolder(): Promise<string | null>
  /** Null when it may be shared, else the error message. `share`: the one it is for, whose own folder it may be. */
  sharingCheckFolder(path: string, share?: string): Promise<string | null>
  /** For a guest who comes in over Tailscale. */
  sharingInvite(o: InviteAsk): Promise<{ invite: string; expiresAt: number }>
  /**
   * For one who comes in by the public door. It is made once that is open, which may take minutes; `SharingOverview.door`
   * tells how it goes meanwhile. Null: the wait was cancelled, and there is no invite.
   */
  sharingInvitePublic(o: InviteAsk): Promise<{ id: string; invite: string; expiresAt: number } | null>
  /** Ends the wait of `sharingInvitePublic`. */
  sharingCancelPrepare(): Promise<void>
  /** Tries the public door again at once. */
  sharingDoorRetry(): Promise<void>
  sharingCancelInvite(id: string): Promise<void>
  /** Gives the id of the guest it became; null when refused. May take minutes, as the bots are made meanwhile; what goes
   * wrong with one of those is its share's `reason`. */
  sharingAnswer(request: string, approve: boolean): Promise<string | null>
  sharingAddShare(guest: string, sourceProfile: string, rules: ShareRules): Promise<ShareView>
  /** `revision`: the share's when its rules were shown; refused when it has another one by now. */
  sharingUpdateShare(share: string, rules: ShareRules, revision: number): Promise<ShareView>
  sharingStartShare(share: string): Promise<ShareView>
  sharingEndShare(share: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }>
  sharingSetGuest(guest: string, o: { name?: string; expiresAt?: number | null }): Promise<void>
  sharingSuspend(guest: string, on: boolean): Promise<{ stopped: boolean }>
  sharingRevoke(guest: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }>
  sharingLog(guest: string, before?: number): Promise<SharingLogRow[]>
  /** Also of a share that ended. */
  sharingMemories(share: string): Promise<GuestMemory[]>
  sharingForget(share: string, id: string | 'all'): Promise<void>
  /** Puts the notice `otherAccount` away. */
  sharingPutAway(): Promise<SharingOverview>
  sharingEnded(): Promise<EndedShare[]>
  /** Share profiles kept after their share ended. */
  sharingKept(): Promise<{ profile: string; botName: string | null; guestName: string | null; endedAt: number | null }[]>
  sharingDeleteKept(profile: string): Promise<void>
}

/** A table, so that the compiler misses none. */
const METHODS: Record<keyof SharingHostApi, true> = {
  sharingGet: true, sharingSetOn: true, sharingSources: true, sharingPickFolder: true, sharingCheckFolder: true,
  sharingInvite: true, sharingInvitePublic: true, sharingCancelPrepare: true, sharingDoorRetry: true, sharingCancelInvite: true, sharingAnswer: true,
  sharingAddShare: true, sharingUpdateShare: true, sharingStartShare: true, sharingEndShare: true,
  sharingSetGuest: true, sharingSuspend: true, sharingRevoke: true,
  sharingLog: true, sharingMemories: true, sharingForget: true, sharingPutAway: true, sharingEnded: true, sharingKept: true, sharingDeleteKept: true
}
export const SHARING_HOST_METHODS = Object.keys(METHODS) as readonly (keyof SharingHostApi)[]
