import { useSyncExternalStore } from 'react'
import { LocalizedError } from '../../shared/i18n/errors'
import { isPlainApproval, type ProjectDecision } from '../../shared/projects'
import { refreshProjects } from './useProjects'

/** By the proposal's id: the same one can be on several open cards, and in the dialog. */
const running = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach((l) => l())

/**
 * The owner's answer to a proposal. It is done when the state has it too, which is what the cards show. The only
 * caller may be a press of the owner. While one runs, another that says the same is the same one; with edits it fails,
 * so that they are not lost without a word.
 */
export function decideProposal(id: string, decision: ProjectDecision): Promise<void> {
  const found = running.get(id)
  if (found) return isPlainApproval(decision) ? found : Promise.reject(new LocalizedError('projects.decided'))
  const run = (async () => {
    try {
      await window.nisso.projectDecide(id, decision)
    } finally {
      await refreshProjects()
      running.delete(id)
      emit()
    }
  })()
  running.set(id, run)
  emit()
  return run
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

export const useDeciding = (id: string): boolean => useSyncExternalStore(subscribe, () => running.has(id))
