import { useSyncExternalStore } from 'react'

/** A request being approved, one that could not be, or one that was and some of whose bots do not work. */
export type Joining = { id: string; name: string } & ({ state: 'running' } | { state: 'failed'; error: unknown } | { state: 'partly'; bots: { name: string; reason: string | null }[] })

// Approving takes minutes, longer than anyone keeps the dialog open; so this lives outside of it.
let all: readonly Joining[] = []
const listeners = new Set<() => void>()

function set(next: readonly Joining[]): void {
  all = next
  for (const l of listeners) l()
}
const without = (id: string): Joining[] => all.filter((j) => j.id !== id)

/** Approves a request; not twice at a time. `in`: the id of the guest it became. */
export async function approveJoin(id: string, name: string, onError: (e: unknown) => void): Promise<{ in: string | null } | 'failed' | 'busy'> {
  if (all.some((j) => j.id === id && j.state === 'running')) return 'busy'
  set([...without(id), { id, name, state: 'running' }])
  try {
    const guest = await window.nisso.sharingAnswer(id, true)
    set(without(id))
    return { in: guest }
  } catch (error) {
    onError(error)
    set([...without(id), { id, name, state: 'failed', error }])
    return 'failed'
  }
}

/** Approved, but these bots do not work. */
export const tellPartly = (id: string, name: string, bots: { name: string; reason: string | null }[]): void => set([...without(id), { id, name, state: 'partly', bots }])

/** The owner has read what came of it. */
export function forgetJoining(id: string): void {
  if (all.some((j) => j.id === id && j.state !== 'running')) set(without(id))
}

export const useJoining = (): readonly Joining[] =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    () => all
  )

/** Test hook. */
export const resetJoining = (): void => set([])
