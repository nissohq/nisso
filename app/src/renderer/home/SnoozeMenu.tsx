import { Clock } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { snoozeOptions, type InboxItem } from '../../shared/inbox'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { isMobile } from '../mobile/platform'

const OPEN_EVENT = 'nisso:snooze-open'

/** `Snooze`: tomorrow 9, today 18 or until new activity. */
export function SnoozeMenu({ item, onDone, icon }: { item: InboxItem; onDone?: () => void; /** A round clock button with the choices in a popover (list row hover). */ icon?: boolean }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mobile = isMobile()
  const root = useRef<HTMLSpanElement>(null)
  // One menu open at a time: opening announces itself, others close; an outside click or Escape closes this one.
  useEffect(() => {
    if (!open) return
    const onOther = (e: Event) => {
      if ((e as CustomEvent).detail !== root.current) setOpen(false)
    }
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener(OPEN_EVENT, onOther)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener(OPEN_EVENT, onOther)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  const toggle = () => {
    if (!open) window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: root.current }))
    setOpen((o) => !o)
  }
  const pick = async (until: number | 'activity') => {
    setBusy(true)
    setError(null)
    try {
      await window.nisso.inboxSnooze(item.key, until)
      setOpen(false)
      onDone?.()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className={icon ? 'ia-snooze ia-snooze-icon' : 'ia-snooze'} ref={root}>
      {icon ? (
        <button type="button" className="ir-act" aria-label={t('home.snooze.label')} title={t('home.snooze.label')} aria-expanded={open} onClick={toggle}>
          <Clock size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" className={mobile ? 'm-btn' : 'btn-ghost'} aria-expanded={open} onClick={toggle}>
          {t('home.snooze.label')}
        </button>
      )}
      {open && (
        <span className={icon ? 'ia-snooze-list ia-snooze-pop' : 'ia-snooze-list'} role="group" aria-label={t('home.snooze.label')}>
          {snoozeOptions(Date.now()).map((o) => (
            <button key={o.label} type="button" className={mobile ? 'm-btn' : 'btn-outline'} disabled={busy} onClick={() => void pick(o.until)}>
              {t(o.labelKey)}
            </button>
          ))}
        </span>
      )}
      {error && <span className="login-error" role="alert">{error}</span>}
    </span>
  )
}
