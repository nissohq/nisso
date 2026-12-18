import { AUTOMATIC_SOURCES, type SessionListItem } from '../../shared/chat'
import { countsTowardBadge, type InboxItem } from '../../shared/inbox'

const AUTOMATIC = new Set<string>(AUTOMATIC_SOURCES)

/** The newest conversation in which the bot waits for the owner's answer. */
export function waitingSession(profile: string, items: InboxItem[], nowS: number): string | null {
  const waiting = items.filter((i) => i.who === profile && i.sessionId && countsTowardBadge(i, nowS))
  return waiting.sort((a, b) => b.at - a.at)[0]?.sessionId ?? null
}

/** The last conversation the owner had with the bot. */
export function lastSession(sessions: SessionListItem[]): SessionListItem | null {
  const own = sessions.filter((s) => !AUTOMATIC.has(s.source ?? ''))
  return own.sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))[0] ?? null
}

/** What a click on the bot shows: where it waits, else the last conversation the owner had with it; null: a new one. */
export function pickSession(profile: string, items: InboxItem[], sessions: SessionListItem[], nowS: number): string | null {
  return waitingSession(profile, items, nowS) ?? lastSession(sessions)?.id ?? null
}
