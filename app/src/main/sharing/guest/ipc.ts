import type { Handlers } from '../../../core/remote-handlers'
import { IPC } from '../../../shared/ipc'
import { SHARING_GUEST_METHODS } from '../../../shared/sharing-guest'
import type { Connections } from './connections'
import type { GuestMcp } from './mcp-lend'

const OWN_MCP = new Set<string>(['guestOwnMcp', 'guestLendMcp', 'guestForgetAlways', 'guestAnswerTool'])

/**
 * The SharingGuestApi. All of its arguments are strings, but for the switch of guestLendMcp; guestAnswerTool's answer
 * is checked against ToolAnswer by GuestMcp. The guest's own MCP servers are GuestMcp's, when there is one.
 */
export function sharingGuestHandlers(c: Connections, mcp?: GuestMcp): Handlers {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  return Object.fromEntries(SHARING_GUEST_METHODS.map((m) => {
    const target = (mcp && OWN_MCP.has(m) ? mcp : c) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
    return [IPC[m], async (a?: unknown, b?: unknown, x?: unknown): Promise<unknown> => target[m].call(target, str(a), str(b), m === 'guestLendMcp' ? x === true : str(x))]
  }))
}
