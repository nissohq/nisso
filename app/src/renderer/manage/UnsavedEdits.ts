import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'

/** Whether any engine-page editor holds text that differs from what it loaded. The profile switchers
 * read it to ask before a switch throws those edits away. */
export interface UnsavedEdits {
  dirty: boolean
  mark: (key: string, on: boolean) => void
}

export const UnsavedEditsContext = createContext<UnsavedEdits>({ dirty: false, mark: () => {} })

export const useUnsavedEdits = () => useContext(UnsavedEditsContext)

/** Page-level state for the provider. */
export function useUnsavedEditsState(): UnsavedEdits {
  const [keys, setKeys] = useState<ReadonlySet<string>>(new Set())
  const mark = useCallback(
    (key: string, on: boolean) =>
      setKeys((prev) => {
        if (prev.has(key) === on) return prev
        const n = new Set(prev)
        if (on) n.add(key)
        else n.delete(key)
        return n
      }),
    []
  )
  return useMemo(() => ({ dirty: keys.size > 0, mark }), [keys, mark])
}

/** An editor reports its unsaved state under `key`; unmounting clears it. */
export function useReportUnsaved(key: string, on: boolean): void {
  const { mark } = useUnsavedEdits()
  useEffect(() => {
    mark(key, on)
    return () => mark(key, false)
  }, [key, on, mark])
}
