import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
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
export const ok = (v: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] })
export const fail = (m: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: m }] })

/** Every tool returns a result; nothing is thrown to the SDK. */
export const safe = (fn: (a: Args) => Promise<unknown> | unknown) => async (a: Args): Promise<CallToolResult> => {
  try {
    return ok(await fn(a && typeof a === 'object' ? a : {}))
  } catch (e) {
    return fail(e instanceof Error && e.message ? errorMessage(e) : 'An unexpected error occurred.')
  }
}
