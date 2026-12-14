import { Dialog as Radix } from 'radix-ui'
import { useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
import { errorText } from '../../ui/errorText'
import { useT } from '../../i18n/I18nProvider'
import { Btn } from '../ui'
import './sharing.css'

/** The blue button: the one step forward of a screen. */
export function PrimaryBtn({ children, onClick, disabled, ref }: { children: ReactNode; onClick?: () => void; disabled?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button type="button" ref={ref} className="st-btn sh-primary" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

/** The head of a page that takes the section's place. Its title has the focus when the page appears. */
export function PageHead({ back, onBack, title, children, ref }: { back: string; onBack: () => void; title: string; children?: ReactNode; ref?: RefObject<HTMLHeadingElement | null> }) {
  const own = useRef<HTMLHeadingElement>(null)
  const head = ref ?? own
  useEffect(() => {
    head.current?.focus()
    head.current?.scrollIntoView?.({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <header className="sh-page-head">
      <button type="button" className="st-link sh-back" onClick={onBack}>
        <span aria-hidden="true">‹ </span>
        {back}
      </button>
      <h2 className="st-title" ref={head} tabIndex={-1}>
        {title}
      </h2>
      {children}
    </header>
  )
}

/**
 * A dialog that keeps the keyboard inside, closes on Escape (not on a click beside it, which would lose what was filled
 * in), and gives the focus back to what opened it; to `returnTo` when that is gone.
 */
export function ShDialog({ title, onClose, returnTo, wide, focusTitle, children }: { /** The focus begins on the title, where no key does anything. */ focusTitle?: boolean; title: string; onClose: () => void; returnTo?: RefObject<HTMLElement | null>; wide?: boolean; children: ReactNode }) {
  const [opener] = useState(() => document.activeElement)
  const head = useRef<HTMLHeadingElement>(null)
  return (
    <Radix.Root open onOpenChange={(open) => !open && onClose()}>
      <Radix.Portal>
        <Radix.Overlay className="st-dialog-backdrop">
          <Radix.Content
            className={wide ? 'st-dialog sh-dialog sh-dialog-wide' : 'st-dialog sh-dialog'}
            aria-describedby={undefined}
            onOpenAutoFocus={(e) => {
              if (!focusTitle) return
              e.preventDefault()
              head.current?.focus()
            }}
            onInteractOutside={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              const back = opener instanceof HTMLElement && opener !== document.body && opener.isConnected ? opener : returnTo?.current
              back?.focus()
            }}
          >
            <Radix.Title ref={head} tabIndex={-1} className="st-dialog-title sh-dialog-title">{title}</Radix.Title>
            {children}
          </Radix.Content>
        </Radix.Overlay>
      </Radix.Portal>
    </Radix.Root>
  )
}

/**
 * Asks before what cannot be undone. The way back comes first, so it has the focus when the dialog appears. Stays, and
 * says why, when `onYes` fails.
 */
export function ConfirmDialog({ title, yes, no, onYes, onClose, returnTo, children }: { title: string; yes: string; no?: string; onYes: () => unknown; onClose: () => void; returnTo?: RefObject<HTMLElement | null>; children: ReactNode }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = () => {
    if (busy) return
    setBusy(true)
    setError(null)
    void Promise.resolve()
      .then(onYes)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <ShDialog title={title} onClose={() => !busy && onClose()} returnTo={returnTo}>
      {children}
      {error && (
        <p className="sh-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={onClose}>
          {no ?? t('common.cancel')}
        </Btn>
        <Btn danger disabled={busy} onClick={run}>
          {busy ? t('sharing.host.working') : yes}
        </Btn>
      </div>
    </ShDialog>
  )
}

/** Copies `text`. The result is read out too. */
export function CopyBtn({ text, label, primary, onCopied }: { text: string; label: string; primary?: boolean; onCopied?: () => void }) {
  const { t } = useT()
  const [state, setState] = useState<'copied' | 'failed' | null>(null)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => void (live.current = false)
  }, [])
  const copy = () =>
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          if (!live.current) return
          setState('copied')
          onCopied?.()
        },
        () => live.current && setState('failed')
      )
  return (
    <span className="sh-copy">
      {state === 'failed' ? (
        <span className="sh-bad" role="alert">
          {t('sharing.copyFailed')}
        </span>
      ) : (
        <span className="sh-ok" role="status">
          {state === 'copied' ? t('sharing.copied') : ''}
        </span>
      )}
      <button type="button" className={primary ? 'st-btn sh-primary' : 'st-btn'} onClick={copy}>
        {label}
      </button>
    </span>
  )
}
