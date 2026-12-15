// What a guest's Nisso and its host's Nisso say to each other, over Tailscale. The host believes nothing it gets this
// way. Shared (main and renderer): no Node imports.
//
//   POST /guest/join       JoinAsk             login                  JoinAnswer
//   POST /guest/claim      ClaimAsk            login (the request's)  ClaimAnswer
//   POST /guest/rpc/<name> {args}              all gates              GuestAnswer<what GuestRpc[name] gives>
//   POST /guest/upload?share=&name=  raw body  all gates              GuestAnswer<UploadAnswer>
//   GET  /guest/download?share=&path=          all gates              the file, as an octet-stream attachment
//   WS   /guest/events, first EventsAsk        all gates              GuestPush; closes with GUEST_CLOSE
//
// Where all gates are passed the token travels as `Authorization: Bearer <token>`; in EventsAsk on the WS.
//   A failed gate   401 {ok:false, error:'refused'}, or 403 {ok:false, error:'suspended' | 'expired'}
//   rpc, upload     200 GuestAnswer: past the gates an error is a 200 too
//   download        200 and the bytes, else 404 {ok:false, error}
//   join, claim     200 and the bare answer, else 401 {ok:false, error:'refused'}
//
// From the internet (the public door) nobody says who a guest is, so it proves that with a key. Instead of `claim`:
//   GET  /guest/ping       PING_HEADER: 32 hex digits                PingAnswer
//   POST /guest/challenge  ChallengeAsk                              ChallengeAnswer, for any key
//   POST /guest/join       KeyJoinAsk                                KeyJoinAnswer
//   POST /guest/session    SessionAsk                                SessionAnswer, or 403 as below
// The token of a session goes where the token goes otherwise. KEY_HEADER is sent with every request: it only says whose
// place in the queue this is. What is signed is `signedText(origin, key id, nonce)` of core/auth. There a 401 is
//   session   the session or the nonce is not good (any more): ask for another
//   stranger  no key that the host knows, or not signed with it: ask again, later
//   refused   to `join`: the code is not good. Elsewhere it is for good, and only a key that was proven hears it.
// A host that is busy, or where something failed before it was told whether to refuse, cuts the connection: the guest
// asks again later. Only a 401 ends anything.
import type { StoredRow } from './chat'
import type { ShareMemory } from './sharing'

export const GUEST_PROTOCOL = 1
export const UPLOAD_LIMIT = 25 * 1024 * 1024
/** "uploads" in Hungarian. Part of the protocol and of every shared folder on disk: the guest refuses an answer whose
 * path starts with anything else, so a host and a guest of different versions only work together while it stays. */
export const UPLOAD_FOLDER = 'feltoltes'
/** Why the host closes `/guest/events`; `stopped` is suspended or expired, `session`: sign in again. */
export const GUEST_CLOSE = { refused: 4401, stopped: 4403, session: 4408, protocol: 4409 } as const

/** By the door it is for. An older Nisso takes one of the public door for no invite. */
/** The first version that can join with a `nisso2.` invite. To be checked at the release that brings the public door. */
export const PUBLIC_DOOR_SINCE = '0.1.1'
const INVITES = { tailnet: 'nisso1.', public: 'nisso2.' } as const

/** `nisso1.` or `nisso2.` + base64url of {"u": url, "c": code}. */
export function makeInvite(url: string, code: string, door: DoorName = 'tailnet'): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ u: url, c: code }))
  return INVITES[door] + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The ports Tailscale Funnel knows, as `URL.port` has them. */
const PUBLIC_PORTS = ['', '8443', '10000']

/** Null unless it is one, with an https URL on *.ts.net (or http://127.0.0.1 when `dev`). Spaces and line breaks are
 * ignored. `door`: absent for the one on the tailnet. */
export function parseInvite(text: string, dev = false): { url: string; code: string; door?: 'public' } | null {
  const t = String(text ?? '').replace(/\s+/g, '')
  const isPublic = t.startsWith(INVITES.public)
  if (t.length > 4096 || !(isPublic || t.startsWith(INVITES.tailnet))) return null
  try {
    const raw = atob(t.slice(INVITES.public.length).replace(/-/g, '+').replace(/_/g, '/'))
    const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))))
    if (typeof o.u !== 'string' || typeof o.c !== 'string' || !o.c) return null
    const u = new URL(o.u)
    if (u.href !== `${u.origin}/`) return null // a user name, a path, a query
    const known = u.protocol === 'https:' ? /^([a-z0-9-]+\.)+ts\.net$/.test(u.hostname) && (!isPublic || PUBLIC_PORTS.includes(u.port)) : dev && u.protocol === 'http:' && u.hostname === '127.0.0.1'
    return known ? { url: u.origin, code: o.c, ...(isPublic ? { door: 'public' as const } : {}) } : null
  } catch {
    return null
  }
}

export type GuestErrorCode =
  | 'refused' // any failed gate: never says which
  | 'suspended' | 'expired' // only after the token and login were found valid
  // Only at the public door:
  | 'session' // the session, or what was signed for a new one, is not good any more: sign in again
  | 'stranger' // no key that the host knows, or not signed with it
  | 'notReady' | 'limit' | 'badText' | 'tooBig' | 'readOnlyFolder' | 'oldConversation'
  | 'notFound' | 'busy' | 'failed' | 'protocol'

// Python's white space, and JavaScript's.
const WS = '\\s\\x1c-\\x1f\\x85'
// The engine removes leaked paste markers from a prompt before it looks at it (hermes_cli/input_sanitize.py), which can
// bring a command to the front or join the two halves of a reference.
const PASTE_MARKS: [RegExp, string][] = [
  [/\x1b\[200~/g, ''], [/\x1b\[201~/g, ''], [/\^\[\[200~/g, ''], [/\^\[\[201~/g, ''],
  [new RegExp(`(^|[${WS}>:\\])])\\[200~`, 'g'), '$1'],
  [new RegExp(`\\[201~(?=$|[${WS}<[():;.,!?])`, 'g'), ''],
  [new RegExp(`(^|[${WS}>:\\])])00~`, 'g'), '$1'],
  [new RegExp(`01~(?=$|[${WS}<[():;.,!?])`, 'g'), '']
]
const PASTE_PASSES = 10
const COMMAND = new RegExp(`^[${WS}]*/[^/${WS}]*(?:[${WS}]|$)`)
// The engine's REFERENCE_PATTERN and _PLUGIN_REFERENCE_PATTERN (agent/context_references.py), or a little more than those.
const REFERENCE = /(?<![\w/])@(?:(?:diff|staged)\b|[a-zA-Z][\w-]*:[\S﻿])/

/** Null when the engine would take the text as it is. */
export function forbiddenText(text: string): 'command' | 'reference' | null {
  // Each step is judged, not only the last: how many of them the engine takes is its own business (a steer is not cleaned at all).
  for (let i = 0; i < PASTE_PASSES; i++) {
    if (COMMAND.test(text)) return 'command'
    if (REFERENCE.test(text)) return 'reference'
    const next = PASTE_MARKS.reduce((t, [mark, by]) => t.replace(mark, by), text)
    if (next === text) return null
    text = next
  }
  return 'command' // markers within markers within markers: nobody's paste
}

/** How a guest comes in: over the tailnet, where Tailscale says who it is, or from the internet, with a key of its own. */
export type DoorName = 'tailnet' | 'public'

/** The HTTP statuses of `/guest/*`. */
export const GUEST_STATUS = { ok: 200, refused: 401, stopped: 403, notFound: 404 } as const

export type GuestFailure<E extends GuestErrorCode = GuestErrorCode> = { ok: false; error: E }
export type GuestAnswer<T> = { ok: true; value: T } | GuestFailure
/** The body of a 401 and of a 403. */
export type GateFailure = GuestFailure<'refused' | 'suspended' | 'expired' | 'session' | 'stranger'>

export interface UploadAnswer {
  /** Relative to the lent folder: what `submit` takes. */
  name: string
}

export const PING_HEADER = 'x-nisso-ping'
export const KEY_HEADER = 'x-nisso-key'

export interface PingAnswer {
  ping: string
}
/** `key` is always a key's id: the first 16 hex digits of the SHA-256 of the public key. */
export interface ChallengeAsk {
  key: string
}
export interface ChallengeAnswer {
  nonce: string
}
export interface KeyJoinAsk {
  code: string
  device: string
  /** Ed25519, base64url of the raw key. */
  publicKey: string
  nonce: string
  origin: string
  sig: string
}
/** The same again when the same is asked again. */
export interface KeyJoinAnswer {
  number: string
}
export interface SessionAsk {
  key: string
  nonce: string
  origin: string
  sig: string
}
/** `waiting`: for the owner's approval. `ttlMs`: how long the token is good, from now. */
export type SessionAnswer = { state: 'in'; token: string; ttlMs: number } | { state: 'waiting' }

export interface EventsAsk {
  token: string
  protocol: number
}

export interface GuestBot {
  share: string
  name: string
  description: string
  avatar: string | null
  state: 'ready' | 'stopped'
  /** `guestMcp`: the bot may use the guest's own MCP servers; only then does the guest call `mcpOffer` for it. */
  rules: { memory: ShareMemory; folder: { name: string; write: boolean } | null; terminal: boolean; webSearch: boolean; mcp: string[]; guestMcp: boolean }
  dailyLimit: number
  remaining: number
}

export interface GuestHello {
  protocol: number
  hostName: string
  guestName: string
  expiresAt: number | null
  bots: GuestBot[]
}

export interface GuestSessionRow {
  id: string
  title: string | null
  preview: string | null
  lastActive: number | null
}

export interface GuestOpened {
  id: string
  share: string
  title: string | null
  /** Of each row the host picks what the guest may see: never the engine's own rows as they came. */
  rows: StoredRow[]
  hasOlder: boolean
  running: boolean
  /** Begun under another promptRevision: the guest's OpenedSession says 'oldRules'. */
  readOnly: boolean
  pending: GuestQuestion[]
  waiting: boolean
  /** Guest tools were on offer in it: it writes no shared memory from then on. */
  guestTools: boolean
}

/** Clarify only. */
export interface GuestQuestion {
  id: string
  params: unknown
}

/** POST /guest/rpc/<name>, JSON {args} → GuestAnswer */
export interface GuestRpc {
  hello(protocol: number): GuestHello
  sessions(share: string, offset: number): GuestSessionRow[]
  open(session: string): GuestOpened
  /** `rows`: picked as in GuestOpened. */
  older(session: string, offset: number): { rows: StoredRow[]; hasOlder: boolean }
  close(session: string): null
  create(share: string): GuestOpened
  /**
   * `files`: names that upload gave. The host checks each, and puts it into the text as a plain path: never as an
   * attachment of ChatService, which makes an `@file:` reference of it. `key`: made by the guest; a key seen before is
   * not sent again. ChatService's 'readonly' answer is the error `busy`.
   */
  submit(session: string, text: string, files: string[], key: string): { status: 'streaming' | 'queued'; remaining: number }
  steer(session: string, text: string, key: string): { status: 'queued' | 'rejected'; remaining: number }
  interrupt(session: string): null
  respond(session: string, question: string, answer: unknown): null
  /** What the guest lends this bot of its own MCP servers; `[]` withdraws all. The host checks it with parseOffer. */
  mcpOffer(share: string, servers: OfferedServer[]): { tools: number }
  /** The answer to an `mcpCall` push. */
  mcpResult(call: string, outcome: GuestToolOutcome): null
}

/** A table, so that the compiler misses none. */
const METHODS: Record<keyof GuestRpc, true> = {
  hello: true, sessions: true, open: true, older: true, close: true, create: true, submit: true, steer: true, interrupt: true, respond: true,
  mcpOffer: true, mcpResult: true
}
export const GUEST_METHODS = Object.keys(METHODS) as readonly (keyof GuestRpc)[]

export type GuestPush =
  | { type: 'chat'; session: string; event: { type: string; payload: unknown; seq?: number } }
  | { type: 'question'; session: string; question: GuestQuestion }
  | { type: 'waiting'; session: string; on: boolean; unanswered?: boolean } // an approval at the host, or that nobody answered one in time: nothing about what
  | { type: 'changed' } // call hello again
  | { type: 'ping' }
  | { type: 'mcpCall'; share: string; call: GuestToolCall } // answered with mcpResult
  | { type: 'mcpCancel'; call: string }
  | { type: 'guestTools'; session: string } // this conversation used a guest tool

// ---- the guest's own MCP servers: the host's bot calls a tool, the guest's app runs it

/** The MCP server each share that allows it gets in its engine config; an owner's server of this name is never lent. */
export const GUEST_MCP_SERVER = 'nisso_guest'
/** `schema` in bytes of JSON; `args` and `result` in characters of JSON and of text. */
export const GUEST_MCP_LIMITS = { servers: 16, tools: 64, description: 2000, schema: 16_384, args: 100_000, result: 1_000_000 } as const
/** Milliseconds, shortest first: the guest's question, the host's relay, the engine's tool timeout. */
export const GUEST_MCP_TIMES = { ask: 240_000, relay: 270_000, engine: 300_000 } as const
/** A server's or a tool's name. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/

export interface OfferedTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** The server's hint; it never skips the guest's question. */
  readOnly: boolean
}

export interface OfferedServer {
  name: string
  tools: OfferedTool[]
}

/** `key`: of the guest message that started the turn the call is part of. */
export interface GuestToolCall {
  id: string
  session: string
  key: string
  server: string
  tool: string
  args: Record<string, unknown>
}

export type GuestToolOutcome =
  /** `dropped`: non-text parts left out. */
  | { ok: true; text: string; isError: boolean; dropped: number }
  | { ok: false; reason: 'refused' | 'notOffered' | 'notInTurn' | 'failed' | 'timeout' | 'gone' }

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isName = (v: unknown): v is string => typeof v === 'string' && MCP_NAME.test(v) && v !== '__proto__'

/** A copy of it as JSON, within `limit` bytes; null if it is none, or larger. */
function jsonObject(v: unknown, limit: number): Record<string, unknown> | null {
  if (!isPlain(v)) return null
  let text: string
  try {
    text = JSON.stringify(v)
  } catch {
    return null // a cycle, a BigInt
  }
  if (new TextEncoder().encode(text).length > limit) return null
  const copy: unknown = JSON.parse(text)
  return isPlain(copy) ? copy : null
}

function toolOf(v: unknown): OfferedTool | null {
  if (!isPlain(v)) return null
  const { name, description, inputSchema, readOnly } = v
  if (!isName(name) || typeof description !== 'string' || description.length > GUEST_MCP_LIMITS.description || typeof readOnly !== 'boolean') return null
  const schema = jsonObject(inputSchema, GUEST_MCP_LIMITS.schema)
  return schema && { name, description, inputSchema: schema, readOnly }
}

/** Null unless it is one, within the limits; names deduplicated, the first kept. */
export function parseOffer(v: unknown): OfferedServer[] | null {
  if (!Array.isArray(v) || v.length > GUEST_MCP_LIMITS.servers) return null
  let tools = 0
  const servers = new Map<string, OfferedServer>()
  for (const s of v) {
    if (!isPlain(s) || !isName(s.name) || !Array.isArray(s.tools)) return null
    tools += s.tools.length // as sent: the duplicates too
    if (tools > GUEST_MCP_LIMITS.tools) return null
    const own = new Map<string, OfferedTool>()
    for (const t of s.tools) {
      const tool = toolOf(t)
      if (!tool) return null
      if (!own.has(tool.name)) own.set(tool.name, tool)
    }
    if (!servers.has(s.name)) servers.set(s.name, { name: s.name, tools: [...own.values()] })
  }
  return [...servers.values()]
}

/** The chat events a guest gets; every other one stays on the host. In `error` the host replaces the message with a general one. */
export const GUEST_EVENTS: ReadonlySet<string> = new Set([
  'message.start', 'message.delta', 'message.interim', 'message.complete',
  'reasoning.delta', 'reasoning.available',
  'tool.start', 'tool.complete',
  'error', 'session.title', 'resync',
  // These two end a turn of which nothing will stream here: it runs in another process.
  'readonly', 'forwarded',
  // Only of a question the guest was sent: the engine also withdraws approvals and secrets with it.
  'request.cancel'
])

export interface JoinAsk {
  code: string
  device: string
}

export interface ClaimAsk {
  request: string
  secret: string
}

/** `number`: 6 digits. */
export interface JoinAnswer {
  request: string
  secret: string
  number: string
}

/** The token is given once. */
export type ClaimAnswer = { state: 'waiting' } | { state: 'refused' } | { state: 'approved'; token: string }
