import { useCallback, useEffect, useState } from 'react'
import type { SessionTask } from '../../shared/home'

/**
 * The session's kanban tasks. Loaded once, then refreshed whenever main reports a board change
 * (the existing kanban events feed -> `onBoardChanged`), so no extra socket is opened.
 */
export function useSessionTasks(sessionId: string | null, profile: string): SessionTask[] {
  const [tasks, setTasks] = useState<SessionTask[]>([])
  const load = useCallback(async () => {
    const api = window.nisso
    if (!sessionId || !api?.sessionTasks) return []
    try {
      return await api.sessionTasks(sessionId, profile)
    } catch {
      return null
    }
  }, [sessionId, profile])

  useEffect(() => {
    let alive = true
    setTasks([])
    const refresh = () =>
      void load().then((r) => {
        if (alive && r) setTasks(r)
      })
    refresh()
    const off = window.nisso?.onBoardChanged?.(() => refresh())
    return () => {
      alive = false
      off?.()
    }
  }, [load])
  return tasks
}
