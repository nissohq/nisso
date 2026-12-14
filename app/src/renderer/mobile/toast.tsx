import { useEffect, useState, useSyncExternalStore } from 'react'
import { Check } from 'lucide-react'

const TOAST_MS = 4000

let current: { text: string; n: number } | null = null
const listeners = new Set<() => void>()

/** A short confirmation over the bottom bar; it outlives the screen that asked for it. */
export function showToast(text: string): void {
  current = { text, n: (current?.n ?? 0) + 1 }
  for (const fn of listeners) fn()
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

export function Toast() {
  const toast = useSyncExternalStore(subscribe, () => current)
  const [gone, setGone] = useState(toast?.n ?? 0)
  const n = toast?.n ?? 0
  useEffect(() => {
    if (n === gone) return
    const timer = setTimeout(() => setGone(n), TOAST_MS)
    return () => clearTimeout(timer)
  }, [n, gone])
  return (
    <div className="m-toast-area" role="status">
      {toast && n !== gone && (
        <p className="m-toast">
          <Check size={16} strokeWidth={2} aria-hidden="true" /> {toast.text}
        </p>
      )}
    </div>
  )
}
