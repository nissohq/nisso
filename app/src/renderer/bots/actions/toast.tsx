// One toast for the bot actions (BotCreate-16: "Sage paused. … Undo"). Imperative, so it survives the
// page that raised it (a delete navigates back to the list) without an app-level host.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import './bot-actions.css'

export interface BotToast {
  text: string
  /** The server's own words, shown only on hover. */
  detail?: string
  action?: { label: string; run(): void }
  tone?: 'bad'
}

let current: (BotToast & { n: number }) | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => {
  for (const l of listeners) l()
}
let root: Root | null = null

function ToastView() {
  const t = useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    () => current
  )
  const [shown, setShown] = useState<number | null>(null)
  useEffect(() => {
    if (!t) return
    setShown(t.n)
    const ms = t.action ? 8000 : 4500
    const h = setTimeout(() => {
      if (current?.n === t.n) {
        current = null
        emit()
      }
    }, ms)
    return () => clearTimeout(h)
  }, [t])
  if (!t || shown === null) return null
  return (
    <div className={`ba-toast${t.tone === 'bad' ? ' is-bad' : ''}`} role="status">
      <span title={t.detail || undefined}>{t.text}</span>
      {t.action && (
        <button
          type="button"
          className="ba-toast-act"
          onClick={() => {
            const a = t.action!
            current = null
            emit()
            a.run()
          }}
        >
          {t.action.label}
        </button>
      )}
    </div>
  )
}

export function showBotToast(t: BotToast): void {
  current = { ...t, n: ++seq }
  if (!root && typeof document !== 'undefined') {
    const el = document.createElement('div')
    el.className = 'ba-toast-host'
    document.body.appendChild(el)
    root = createRoot(el)
    root.render(<ToastView />)
  }
  emit()
}

/** Drops the toast now (e.g. the pause toast once the bot was resumed elsewhere). */
export function dismissBotToast(): void {
  if (!current) return
  current = null
  emit()
}

/** Test hook. */
export function currentBotToast(): BotToast | null {
  return current
}
export function clearBotToast(): void {
  current = null
  emit()
}
