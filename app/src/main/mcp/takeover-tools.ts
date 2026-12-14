import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as z from 'zod'
import type { TakeoverKind } from '../../shared/browser'
import type { TakeoverService } from '../browser/takeover'
import { advertise, safe, type Args } from './tool-kit'
import { currentOwnerName } from '../prefs'
import { uiNames } from '../reply-language'
import { IDENTITY } from '../../shared/identity'

export type TakeoverToolsService = Pick<TakeoverService, 'request' | 'status'>

export const TAKEOVER_TOOL_NAMES = ['request_takeover', 'takeover_status'] as const

const KINDS: readonly TakeoverKind[] = ['sign_in', 'captcha', 'payment', 'other']
const MAX_INSTRUCTION = 300

const bad = (m: string): never => {
  throw new Error(m)
}

const requestSchema = (owner: string) =>
  advertise({
    instruction: z.string().describe(`What ${owner} should do in the browser, in one or two sentences (at most 300 characters). E.g. "Sign in to the Meta Business account."`),
    kind: z.enum(['sign_in', 'captcha', 'payment', 'other']).describe('sign_in = sign-in, captcha = verification code, payment = payment, other = something else'),
    site: z.string().optional().describe('The site where help is needed (e.g. business.facebook.com).')
  })
const STATUS_SCHEMA = advertise({
  request_id: z.string().optional().describe('The id request_takeover gave you; without it, your latest request.')
})

/**
 * "Take over": the bot asks the owner to take over its embedded browser (the app's Browser tab) for a sign-in, a captcha
 * or a payment. `profile` is the profile of the MCP url path (never an argument), so a bot reaches only its own browser.
 */
export function registerTakeoverTools(server: McpServer, svc: TakeoverToolsService, profile: string): void {
  const owner = currentOwnerName()
  server.registerTool(
    'request_takeover',
    {
      description:
        `Asks ${owner} to take over your browser on the ${IDENTITY.productName} ${uiNames.browser()} tab (sign-in, captcha, payment), and returns immediately with {request_id, expires_at}; the request lives for 30 minutes. ` +
        `NEVER ask them for a password or code and never try to type one: ${owner} types it into the page themselves, while you see nothing and do nothing. ` +
        'Afterwards do not touch the browser: you get the outcome (done, skipped, vault, expired) in the conversation, or takeover_status returns it. ' +
        '"done" is not verified: re-read the page before you continue. On "vault", fill it in with your browser_vault fill tool for the page\'s origin. ' +
        `If the browser cannot be reached (connection refused), the ${IDENTITY.productName} is not open or using the ${uiNames.browser()} is turned off: tell ${owner}, do not try another browser.`,
      inputSchema: requestSchema(owner)
    },
    safe(async (a: Args) => {
      const instruction = typeof a.instruction === 'string' ? a.instruction.trim() : ''
      if (!instruction) bad('The instruction (instruction) must not be empty.')
      if (instruction.length > MAX_INSTRUCTION) bad('The instruction can be at most 300 characters.')
      const kind = KINDS.includes(a.kind as TakeoverKind) ? (a.kind as TakeoverKind) : bad('kind must be sign_in, captcha, payment or other.')
      const site = typeof a.site === 'string' && a.site.trim() ? a.site.trim().slice(0, 200) : undefined
      const r = await svc.request(profile, { instruction, kind, site })
      return { request_id: r.id, status: r.status, expires_at: new Date(r.expiresAt).toISOString() }
    })
  )
  server.registerTool(
    'takeover_status',
    {
      description: 'The state of one of your takeover requests (pending, done, skipped, vault, expired); without request_id, the latest one.',
      inputSchema: STATUS_SCHEMA
    },
    safe((a: Args) => {
      const id = typeof a.request_id === 'string' && a.request_id.trim() ? a.request_id.trim() : undefined
      return svc.status(profile, id)
    })
  )
}
