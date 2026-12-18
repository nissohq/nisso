import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import { SESSION_ID } from '../../shared/chat'
import { errorMessage } from '../../shared/i18n/errors'

/**
 * The SDK parses arguments with the schema before the handler runs, and its failure text is English. So the client is
 * shown the typed JSON schema, while the SDK-side parse accepts any object: the handler and the service validate
 * and answer with the Hungarian message.
 */
export function advertise(shape: z.ZodRawShape) {
  const js = z.toJSONSchema(z.object(shape), { target: 'draft-7', io: 'input' }) as Record<string, unknown>
  delete js.$schema
  return z.looseObject({}).meta(js)
}

export type Args = Record<string, unknown>

/**
 * The stored id of the conversation that called, which the engine's project plugin puts on the calls of some tools (it is
 * not in their schemas). Only while the projects are on: else the plugin leaves alone whatever the model wrote there. An
 * old engine pack has no plugin, so the id must only ever be looked up as one of the url's own profile.
 */
export const sessionArg = (a: Args): string | null => (typeof a._nisso_session === 'string' && SESSION_ID.test(a._nisso_session) ? a._nisso_session : null)

/** The project that the same plugin found for the call; null: none, or it could not tell. As little to be trusted as the id. */
export const projectArg = (a: Args): string | null => (typeof a._nisso_project === 'string' && a._nisso_project ? a._nisso_project : null)

/** What the SDK hands a tool besides its arguments; only the part that is used here. */
export interface CallExtra { _meta?: Record<string, unknown> }

/**
 * The conversation that called, which the engine puts on the request of some tools (`call_meta` in
 * engine/board/nisso_board.py); the model cannot write there. Only one of the url's own profile counts.
 */
export function callOrigin(extra: CallExtra, profile: string): { storedId: string; profile: string } | undefined {
  const id = extra._meta?.['nisso/session']
  return extra._meta?.['nisso/profile'] === profile && typeof id === 'string' && SESSION_ID.test(id) ? { storedId: id, profile } : undefined
}

export const ok = (v: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] })
export const fail = (m: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: m }] })

/** Every tool returns a result; nothing is thrown to the SDK. */
export const safe = (fn: (a: Args, extra: CallExtra) => Promise<unknown> | unknown) => async (a: Args, extra: CallExtra = {}): Promise<CallToolResult> => {
  try {
    return ok(await fn(a && typeof a === 'object' ? a : {}, extra))
  } catch (e) {
    return fail(e instanceof Error && e.message ? errorMessage(e) : 'An unexpected error occurred.')
  }
}
