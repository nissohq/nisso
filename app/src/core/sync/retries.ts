import { HubSkew, HubUnreachable } from './client'

const FIRST_MS = 60_000
/** Failed so often: the owner should know. */
const STUCK_FROM = 3

/**
 * What did not go over is tried again later and later, and at once when it changes (`key`): one bad file must neither
 * hold up the others nor be sent every half minute.
 */
export function retries(o: { maxMs: number; now?: () => number }) {
  const now = o.now ?? Date.now
  const of = new Map<string, { key: string; n: number; next: number }>()
  return {
    waits: (id: string, key: string): boolean => {
      const x = of.get(id)
      return !!x && x.key === key && now() < x.next
    },
    failed(id: string, key: string): void {
      const x = of.get(id)
      const n = x?.key === key ? x.n + 1 : 1
      // The first time may be bad luck: the next pass tries it again.
      of.set(id, { key, n, next: n === 1 ? 0 : now() + Math.min(o.maxMs, FIRST_MS * 2 ** (n - 2)) })
    },
    done: (id: string): void => void of.delete(id),
    /** Forgets what is not there any more. */
    only: (ids: ReadonlySet<string>): void => [...of.keys()].forEach((id) => ids.has(id) || of.delete(id)),
    stuck: (): string[] => [...of].filter(([, x]) => x.n >= STUCK_FROM).map(([id]) => id)
  }
}

/** The other machine does not answer, or not as it should: the whole pass ends. An error of its own (5xx) is one file's. */
export const isAway = (e: unknown): boolean => e instanceof HubSkew || (e instanceof HubUnreachable && !e.reason.startsWith('http 5'))
