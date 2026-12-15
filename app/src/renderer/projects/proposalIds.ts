import type { TurnStep } from '../chat/parts/TurnSteps'
import { inResult, toolOf } from '../chat/toolResult'

const TOOL = /(^|[_.:-])propose_project$/
const ID = /^pp_[0-9a-f]{1,64}$/

/** The proposals that these tool calls made. Only the ids: what is in a proposal is never taken from a conversation. */
export function proposalIds(steps: readonly TurnStep[]): string[] {
  const read = (o: Record<string, unknown>): string | null => (typeof o.proposal_id === 'string' && ID.test(o.proposal_id) ? o.proposal_id : null)
  const ids = steps.flatMap((s) => (TOOL.test(toolOf(s)) && !s.isError ? [inResult(s.result, read)] : []))
  return [...new Set(ids.filter((id) => id !== null))]
}
