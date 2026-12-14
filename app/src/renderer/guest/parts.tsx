import { Dialog as Radix } from 'radix-ui'
import { useState, type ReactNode } from 'react'
import type { GuestBot } from '../../shared/sharing-protocol'
import { useT } from '../i18n/I18nProvider'
import { initials } from '../bots/BotAvatar'
import { Btn } from '../settings/ui'
import { botColor } from '../ui/botColor'
import { errorText } from '../ui/errorText'
import '../settings/settings.css'
import './guest.css'

export function PrimaryBtn({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="st-btn gs-primary" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

export function Pill({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'dim'; children: ReactNode }) {
  return <span className={`gs-pill gs-pill-${tone}`}>{children}</span>
}

/** A lent bot's picture. Not BotAvatar: that asks this machine's engine for it. */
export function GuestAvatar({ bot, size }: { bot: Pick<GuestBot, 'name' | 'avatar'>; size: number }) {
  return (
    <span className="gs-avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.4), background: botColor(bot.name) }} aria-hidden="true">
      {bot.avatar ? <img src={bot.avatar} alt="" draggable={false} /> : initials(bot.name).slice(0, 1)}
    </span>
  )
}

/** Keeps the keyboard inside, closes on Escape but not on a click beside it, and gives the focus back. */
export function GuestDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const [opener] = useState(() => document.activeElement)
  return (
    <Radix.Root open onOpenChange={(open) => !open && onClose()}>
      <Radix.Portal>
        <Radix.Overlay className="st-dialog-backdrop">
          <Radix.Content
            className="st-dialog gs-dialog"
            aria-describedby={undefined}
            onInteractOutside={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
            }}
          >
            <Radix.Title className="st-dialog-title gs-dialog-title">{title}</Radix.Title>
            {children}
          </Radix.Content>
        </Radix.Overlay>
      </Radix.Portal>
    </Radix.Root>
  )
}

/** The way back comes first, and has the focus. Stays, and says why, when `onYes` fails. */
export function GuestConfirm({ title, yes, onYes, onClose, children }: { title: string; yes: string; onYes: () => Promise<void>; onClose: () => void; children: ReactNode }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <GuestDialog title={title} onClose={onClose}>
      <div className="st-dialog-body">{children}</div>
      {error && (
        <p className="gs-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn onClick={onClose}>{t('common.cancel')}</Btn>
        <Btn
          danger
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError(null)
            onYes()
              .then(onClose)
              .catch((e: unknown) => setError(errorText(e)))
              .finally(() => setBusy(false))
          }}
        >
          {yes}
        </Btn>
      </div>
    </GuestDialog>
  )
}
