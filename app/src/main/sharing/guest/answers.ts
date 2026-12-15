// The shapes of what a host sends. Only what is named here gets through.
import { z } from 'zod'
import { GUEST_EVENTS, MCP_NAME, UPLOAD_FOLDER, type ClaimAnswer, type GuestBot, type GuestHello, type GuestOpened, type GuestPush, type GuestRpc, type ChallengeAnswer, type JoinAnswer, type KeyJoinAnswer, type SessionAnswer, type UploadAnswer } from '../../../shared/sharing-protocol'

/** Control, direction and zero-width characters, and whatever else shows nothing. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+/gu
/** A text for one line of the screen, without what cannot be seen, cut to its length. */
export const line = (max: number) => z.string().transform((s) => s.slice(0, max * 2).replace(UNSEEN, '').trim().slice(0, max))
/** Never empty. */
const name = line(200).transform((s) => s || '?')
const title = line(500).nullable().transform((s) => s || null)
/** Of a session, a share, a question: it becomes part of an id of ours. */
const id = z.string().regex(/^[\w.:@-]{1,200}$/)
/** A share's id becomes a key of the guest's own files (guest-mcp.json): never one that is no plain key. */
const PROTO = '__proto__'
const shareId = id.refine((s) => s !== PROTO)
/** Goes into a header, or back to the host. */
const secret = z.string().regex(/^[\w.~+/=-]{1,512}$/)
/** In seconds. Where it goes, `timeOf` bounds it. */
const time = z.number().nullable()
/** 2096, in milliseconds. */
const LAST_DATE = 4_000_000_000_000
/** In milliseconds: one that can be shown as a date, or none. */
export const date = z.unknown().transform((v) => (typeof v === 'number' && v >= 0 && v <= LAST_DATE ? v : null))
const count = z.number().transform((n) => Math.min(1_000_000, Math.max(0, Math.floor(n))))
/** Only a picture in itself: an address would be loaded. */
const PICTURE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/
const avatar = z.string().nullable().catch(null).transform((s) => (s && s.length < 2_000_000 && PICTURE.test(s) ? s : null))

const row = z.object({
  id: z.number(),
  role: z.string(),
  content: z.string().nullable(),
  tool_calls: z.any(),
  tool_name: z.string().nullable(),
  tool_call_id: z.string().nullable(),
  reasoning: z.string().nullish(),
  reasoning_content: z.string().nullish(),
  reasoning_details: z.unknown().optional(),
  display_kind: z.string().nullish(),
  display_content: z.string().nullish(),
  timestamp: z.number()
})
const question = z.object({ id, params: z.unknown() })

const bot: z.ZodType<GuestBot> = z.object({
  share: shareId,
  name,
  description: line(2000),
  avatar,
  state: z.enum(['ready', 'stopped']),
  rules: z.object({
    memory: z.enum(['shared', 'read', 'own']),
    folder: z.object({ name, write: z.boolean() }).nullable(),
    terminal: z.boolean(),
    webSearch: z.boolean(),
    mcp: z.array(name).max(100),
    // An older host says nothing of it: then it does not allow it.
    guestMcp: z.boolean().optional().transform((v) => v === true)
  }),
  dailyLimit: count,
  remaining: count
})
/** A bot whose share is named so is left out, and the others stay. */
function withoutProto(v: unknown): unknown {
  return Array.isArray(v) ? v.filter((b) => !(b && typeof b === 'object' && (b as { share?: unknown }).share === PROTO)) : v
}
const hello: z.ZodType<GuestHello> = z.object({ protocol: z.number(), hostName: line(200), guestName: name, expiresAt: date, bots: z.preprocess(withoutProto, z.array(bot).max(100)) })
const opened: z.ZodType<GuestOpened> = z.object({
  id, share: shareId, title, rows: z.array(row), hasOlder: z.boolean(), running: z.boolean(), readOnly: z.boolean(),
  pending: z.array(question).max(100), waiting: z.boolean(),
  // An older host says nothing of it: then none were on offer.
  guestTools: z.boolean().optional().transform((v) => v === true)
})
const nothing = z.unknown().transform(() => null)

/** The value of each method. */
export const VALUES: { [M in keyof GuestRpc]: z.ZodType<ReturnType<GuestRpc[M]>> } = {
  hello,
  sessions: z.array(z.object({ id, title, preview: line(1000).nullable(), lastActive: time })).max(1000),
  open: opened,
  older: z.object({ rows: z.array(row), hasOlder: z.boolean() }),
  close: nothing,
  create: opened,
  submit: z.object({ status: z.enum(['streaming', 'queued']), remaining: count }),
  steer: z.object({ status: z.enum(['queued', 'rejected']), remaining: count }),
  interrupt: nothing,
  respond: nothing,
  mcpOffer: z.object({ tools: count }),
  mcpResult: nothing
}

export const JOIN: z.ZodType<JoinAnswer> = z.object({ request: secret, secret, number: z.string().regex(/^\d{6}$/) })
export const CLAIM: z.ZodType<ClaimAnswer> = z.discriminatedUnion('state', [
  z.object({ state: z.literal('waiting') }),
  z.object({ state: z.literal('refused') }),
  z.object({ state: z.literal('approved'), token: secret })
])
/** A GuestAnswer; the other kind is thrown before. */
export const OK = z.object({ ok: z.literal(true), value: z.unknown() })
/** In the host's folder for uploads, and nowhere else: it goes back in `submit`. Beginning with the folder's name, it is no home folder's path, whatever the name has in it. */
const UPLOAD = new RegExp(String.raw`^${UPLOAD_FOLDER}/(?!\.|\s*$)[^/\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]{1,255}$`, 'u')
export const UPLOADED: z.ZodType<UploadAnswer> = z.object({ name: z.string().regex(UPLOAD) })

export const PUSH: z.ZodType<GuestPush> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('chat'),
    session: id,
    event: z.object({ type: z.string().refine((t) => GUEST_EVENTS.has(t)), payload: z.unknown(), seq: z.number().int().optional().catch(undefined) })
  }),
  z.object({ type: z.literal('question'), session: id, question }),
  z.object({ type: z.literal('waiting'), session: id, on: z.boolean(), unanswered: z.boolean().optional().catch(undefined) }),
  z.object({ type: z.literal('changed') }),
  z.object({ type: z.literal('ping') }),
  // Of the guest's own MCP servers: what the host asks is checked again against what was offered and sent.
  z.object({
    type: z.literal('mcpCall'),
    share: shareId,
    call: z.object({
      id, session: id, key: z.string().min(1).max(200), server: z.string().regex(MCP_NAME), tool: z.string().regex(MCP_NAME), args: z.record(z.string(), z.unknown())
    })
  }),
  z.object({ type: z.literal('mcpCancel'), call: id }),
  z.object({ type: z.literal('guestTools'), session: id })
])

// ---- at a public door

export const CHALLENGE: z.ZodType<ChallengeAnswer> = z.object({ nonce: secret })
export const KEY_JOIN: z.ZodType<KeyJoinAnswer> = z.object({ number: z.string().regex(/^\d{6}$/) })
export const SESSION: z.ZodType<SessionAnswer> = z.discriminatedUnion('state', [
  z.object({ state: z.literal('in'), token: secret, ttlMs: z.number().min(1000).max(24 * 60 * 60 * 1000) }),
  z.object({ state: z.literal('waiting') })
])
