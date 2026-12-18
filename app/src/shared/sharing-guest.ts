// The guest's main process and its screens: the hosts this machine is connected to, and the bots they lent. Shared: no
// Node imports.
import type { GuestBot } from './sharing-protocol'

export type ConnectionState = 'joining' | 'connecting' | 'live' | 'unreachable' | 'suspended' | 'expired' | 'ended' | 'tooOld' | 'stranger'

export interface ConnectionView {
  /** 16 hex digits. */
  id: string
  url: string
  /** Absent: over Tailscale. */
  door?: 'public'
  /** `stranger`: the host does not know this machine, at least not now. */
  state: ConnectionState
  hostName: string | null
  guestName: string | null
  /** While joining. */
  number: string | null
  expiresAt: number | null
  bots: GuestBot[]
  lastSeenAt: number | null
}

/** One of the guest's own MCP servers (of its main bot), as lent to a host. */
export interface OwnMcpServer {
  name: string
  lent: boolean
  state: 'off' | 'starting' | 'on' | 'failed'
  /** Tools the guest allowed for good, for any bot of this host. */
  always: string[]
  /** The same, each with the names of the bots it is allowed for ("always" is per bot). */
  alwaysFor: { tool: string; bots: string[] }[]
  /** How many tools it offers; 0 unless `on`. */
  tools: number
  /** How many of its tools are not offered, because one offer holds at most 16 servers and 64 tools; 0 unless `on`. */
  leftOut: number
}

export interface OwnMcpView {
  connection: string
  /** Some bot of this host allows it. */
  allowed: boolean
  servers: OwnMcpServer[]
  /** Not lendable in v1, and why. */
  refused: { name: string; why: 'oauth' | 'sse' | 'variable' | 'app' | 'broken' }[]
}

/** A host's bot wants to run a tool of the guest's: the push is `guestToolAsk`, and `guestToolDone` (its id) withdraws it. */
export interface ToolQuestion {
  id: string
  /** Remote ids. */
  bot: string
  session: string
  botName: string
  hostName: string
  server: string
  tool: string
  args: unknown
  readOnly: boolean
}

export type ToolAnswer = 'once' | 'always' | 'refuse'

/**
 * The pushes are `guestChanged` (a ConnectionView[]), `guestToolAsk` (a ToolQuestion), `guestToolDone` (its id) and
 * `guestMcpChanged` (no payload: some OwnMcpView may have changed; ask `guestOwnMcp` again).
 */
export interface SharingGuestApi {
  guestConnections(): Promise<ConnectionView[]>
  guestJoin(invite: string): Promise<ConnectionView>
  guestRetry(id: string): Promise<void>
  /** Removes it from this machine only. */
  guestForget(id: string): Promise<void>
  /** Saves a file of the shared folder, with a save dialog; null when cancelled. */
  guestDownload(bot: string, path: string): Promise<string | null>
  guestOwnMcp(connection: string): Promise<OwnMcpView>
  guestLendMcp(connection: string, server: string, on: boolean): Promise<OwnMcpView>
  guestForgetAlways(connection: string, server: string, tool: string): Promise<OwnMcpView>
  guestAnswerTool(id: string, answer: ToolAnswer): Promise<void>
}

/** A table, so that the compiler misses none. */
const METHODS: Record<keyof SharingGuestApi, true> = {
  guestConnections: true, guestJoin: true, guestRetry: true, guestForget: true, guestDownload: true,
  guestOwnMcp: true, guestLendMcp: true, guestForgetAlways: true, guestAnswerTool: true
}
export const SHARING_GUEST_METHODS = Object.keys(METHODS) as readonly (keyof SharingGuestApi)[]

export const remoteBot = (connection: string, share: string): string => `remote:${connection}:${share}`
export const remoteSession = (connection: string, session: string): string => `remote:${connection}:${session}`
/** The wall's question. A whole word only: a message that begins "remote: ..." is not an id. */
export const isRemote = (id: string): boolean => /^remote:\S+$/.test(id)

/** A lent bot as a setting names it. Not its remote id: no call with one of those reaches a handler of this machine. */
export interface LentBot {
  connection: string
  share: string
}
export const isLentBot = (v: unknown): v is LentBot => {
  const { connection, share } = (v && typeof v === 'object' ? v : {}) as Partial<LentBot>
  return typeof connection === 'string' && typeof share === 'string' && share.length <= 200 && parseRemote(remoteBot(connection, share))?.id === share
}

/** Null for a local id, and for a remote one of the wrong shape: ask `isRemote` whether it may go to a local handler. */
export function parseRemote(id: string): { connection: string; id: string } | null {
  const m = /^remote:([0-9a-f]{16}):(\S+)$/.exec(id)
  return m ? { connection: m[1], id: m[2] } : null
}
