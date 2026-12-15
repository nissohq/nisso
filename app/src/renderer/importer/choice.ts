import type { AgentChoice, ImportAgent, ImportChoice, ImportKind, ImportSource } from '../../shared/importer'

/** What is ticked of one agent. What was ticked under it stays when the agent itself is unticked. */
export interface AgentPick {
  isOn: boolean
  persona: boolean
  skills: string[]
  mcp: string[]
  memories: boolean
  conversations: boolean
  range: 'all' | '90d'
  automatic: boolean
  schedules: boolean
  tasks: boolean
  telegram: boolean
}
/** By agent id. */
export type Picks = Record<string, AgentPick>
export type Tick = 'on' | 'mixed' | 'off'

/** What ships with the app anyway does not come along. */
export const ownSkills = (a: ImportAgent) => a.skills.filter((s) => !s.bundled)
export const hasConversations = (a: ImportAgent): boolean => a.sessions.people + a.sessions.automatic > 0
/** Until the count is in, there can be Hindsight memories too. */
export const hasMemories = (a: ImportAgent): boolean => a.memories.files + a.memories.nisso > 0 || a.hindsight?.state !== 'none'

const fullPick = (a: ImportAgent, isOn: boolean): AgentPick => ({
  isOn,
  persona: false,
  skills: ownSkills(a).map((s) => s.id),
  mcp: a.mcp.map((m) => m.name),
  memories: true,
  conversations: true,
  range: 'all',
  automatic: false,
  schedules: true,
  tasks: true,
  telegram: false
})

export const defaultPicks = (agents: ImportAgent[]): Picks => Object.fromEntries(agents.map((a) => [a.id, fullPick(a, !a.isGone)]))

/** After another look: what is still there stays as it was ticked, what is new is ticked as at first. */
export function keptPicks(before: { agents: ImportAgent[]; picks: Picks }, agents: ImportAgent[]): Picks {
  const kept = (old: string[], picked: string[], now: string[]) => now.filter((id) => picked.includes(id) || !old.includes(id))
  const one = (a: ImportAgent): AgentPick => {
    const old = before.agents.find((o) => o.id === a.id)
    const p = before.picks[a.id]
    const fresh = fullPick(a, !a.isGone)
    if (!old || !p) return fresh
    return {
      ...p,
      isOn: p.isOn && (!a.isGone || !!old.isGone),
      skills: kept(ownSkills(old).map((s) => s.id), p.skills, fresh.skills),
      mcp: kept(old.mcp.map((m) => m.name), p.mcp, fresh.mcp)
    }
  }
  return Object.fromEntries(agents.map((a) => [a.id, one(a)]))
}

export const partTick = (picked: number, all: number): Tick => (picked === 0 ? 'off' : picked < all ? 'mixed' : 'on')

/** The parts that are ticked from the start, as far as this agent has them. Schedules of OpenClaw are no choice. */
const partTicks = (a: ImportAgent, p: AgentPick, kind?: ImportKind): Tick[] => [
  ...(ownSkills(a).length ? [partTick(p.skills.length, ownSkills(a).length)] : []),
  ...(a.mcp.length ? [partTick(p.mcp.length, a.mcp.length)] : []),
  ...(hasMemories(a) ? [p.memories ? 'on' : 'off'] as Tick[] : []),
  ...(hasConversations(a) ? [p.conversations ? 'on' : 'off'] as Tick[] : []),
  ...(a.schedules && kind !== 'openclaw' ? [p.schedules ? 'on' : 'off'] as Tick[] : []),
  ...(a.tasks ? [p.tasks ? 'on' : 'off'] as Tick[] : [])
]

/** The main agent makes no bot of its own, so without any part nothing of it would come. */
const isEmptyMain = (a: ImportAgent, p: AgentPick, kind?: ImportKind): boolean => a.main && !p.persona && !p.telegram && partTicks(a, p, kind).every((t) => t === 'off')

export function agentTick(a: ImportAgent, p: AgentPick, kind?: ImportKind): Tick {
  if (!p.isOn || isEmptyMain(a, p, kind)) return 'off'
  return partTicks(a, p, kind).every((t) => t === 'on') ? 'on' : 'mixed'
}

export function toggleAgent(a: ImportAgent, p: AgentPick, kind?: ImportKind): AgentPick {
  if (agentTick(a, p, kind) !== 'off') return { ...p, isOn: false }
  return isEmptyMain(a, p, kind) ? fullPick(a, true) : { ...p, isOn: true }
}

export const toggleOne = (list: string[], id: string): string[] => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])

export function toChoice(source: ImportSource, agents: ImportAgent[], picks: Picks, keys: boolean): ImportChoice {
  const one = (a: ImportAgent): AgentChoice => {
    const p = picks[a.id]
    const conversations = p.conversations && hasConversations(a)
    return {
      id: a.id,
      persona: a.main && a.hasSoul && p.persona,
      // In the order of the source, whatever the order of the clicks was.
      skills: ownSkills(a).map((s) => s.id).filter((id) => p.skills.includes(id)),
      mcp: a.mcp.map((m) => m.name).filter((n) => p.mcp.includes(n)),
      memories: p.memories && hasMemories(a),
      conversations: conversations ? p.range : 'none',
      automatic: conversations && p.automatic,
      // Those of OpenClaw cannot come: they are only listed in the result, so there is nothing to untick.
      schedules: a.schedules > 0 && (p.schedules || source.kind === 'openclaw'),
      tasks: a.tasks > 0 && p.tasks,
      telegram: a.telegram && keys && p.telegram
    }
  }
  return { source, keys, agents: agents.filter((a) => agentTick(a, picks[a.id], source.kind) !== 'off').map(one) }
}
