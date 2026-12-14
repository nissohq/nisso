import { useEffect, useRef, useState } from 'react'
import { LIMITS } from '../ui/heavy'

/**
 * The newest `LIMITS.shown` of a list, and more of it when asked for. It only grows upwards by asking; what comes at its
 * end stays. `more` is false when there are no older ones here: they are to be loaded (`loading`), after `fetched`.
 */
export function useNewest<T extends { id: string }>(list: T[], loading: boolean): { shown: T[]; hidden: boolean; more: () => boolean; fetched: () => void } {
  /** The first one shown. */
  const [first, setFirst] = useState<string | null>(null)
  const asked = useRef(false)
  const wasLoading = useRef(false)
  const at = first === null ? -1 : list.findIndex((x) => x.id === first)
  const start = at >= 0 ? at : Math.max(0, list.length - LIMITS.shown)
  const firstNow = list[start]?.id ?? null
  useEffect(() => {
    const over = wasLoading.current && !loading
    wasLoading.current = loading
    if (asked.current && at > 0) {
      asked.current = false
      setFirst(list[Math.max(0, at - LIMITS.shown)].id)
    } else {
      // It brought none.
      if (over) asked.current = false
      if (firstNow !== first) setFirst(firstNow)
    }
  }, [list, loading, at, first, firstNow])
  return {
    shown: start > 0 ? list.slice(start) : list,
    hidden: start > 0,
    more: () => {
      if (start === 0) return false
      setFirst(list[Math.max(0, start - LIMITS.shown)].id)
      return true
    },
    fetched: () => void (asked.current = true)
  }
}
