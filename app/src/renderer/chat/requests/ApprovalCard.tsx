import { useEffect, useRef, useState } from 'react'
import type { ServerRequest } from '../../../shared/chat'
import { ApprovalCard as ApprovalCardElement } from '../../components/assistant-ui/elements/approval-card'
import { useArmed } from '../../ui/useArmed'
import { AskedParts, useSeen } from './AskedParts'
import { isMobile } from '../../mobile/platform'
import { useT } from '../../i18n/I18nProvider'

/** A server `approval` request: the command, its description and the four answers; a guest's: all of it, once or no. */
export function ApprovalCard({ request, onRespond }: { request: ServerRequest; onRespond: (id: string, result: object) => Promise<void> }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const p = request.params ?? {}
  const allowed: unknown[] | null = Array.isArray(p.choices) && p.choices.length ? p.choices : null
  // Of a guest's.
  const asked = Array.isArray(p.asked) ? p.asked : null
  const { seen, parts } = useSeen(request.id, asked)
  const armed = useArmed(asked ? request.id : undefined)
  const answer = async (choice: string) => {
    setBusy(true)
    try {
      await onRespond(request.id, { choice, ...(asked ? { whole: true } : {}) })
    } finally {
      setBusy(false)
    }
  }
  const on = (choice: string) => (allowed && !allowed.includes(choice) ? undefined : () => void answer(choice))
  const root = useRef<HTMLElement>(null)
  // Opened from the inbox to be read: it begins at the top of the chat, which the keys then move.
  useEffect(() => {
    const el = root.current
    const panel = el?.closest('.dt-discuss-tall')
    if (!el || !panel || !(document.activeElement === document.body || panel.contains(document.activeElement))) return
    el.focus({ preventScroll: true })
    const view = el.closest('.chat-viewport')
    // The messages above it are drawn a little later.
    const timers = [0, 100, 300].map((ms) =>
      setTimeout(() => {
        if (view) view.scrollTop += el.getBoundingClientRect().top - view.getBoundingClientRect().top - 12
      }, ms)
    )
    return () => timers.forEach(clearTimeout)
  }, [request.id])
  if (asked) {
    const who = p.guest && typeof p.guest.name === 'string' ? `${t('sharing.card.behalf', { guest: p.guest.name })} · ${p.guest.bot}` : t('screen.approve.label')
    const look = isMobile() ? ['m-btn m-btn-primary', 'm-btn'] : ['btn', 'btn-outline']
    const once = on('once')
    const no = on('deny')
    return (
      <section ref={root} className="request-card" aria-label={who} tabIndex={0}>
        <p className="request-title asked-who">{who}</p>
        <AskedParts parts={asked} hidden={p.hidden === true} refuseOnly={p.refuseOnly === true} {...parts} />
        {once && !(seen && armed) && <p className="ia-note" role="status">{t('chat.asked.seeAll')}</p>}
        <div className="ia-actions">
          {once && (
            <button type="button" className={look[0]} disabled={busy || !seen || !armed} onClick={once}>
              {t('sharing.card.once')}
            </button>
          )}
          {no && (
            <button type="button" className={look[1]} disabled={busy} onClick={no}>
              {t('sharing.card.no')}
            </button>
          )}
        </div>
      </section>
    )
  }
  return (
    <ApprovalCardElement
      state={busy ? 'running' : 'request'}
      title={t('screen.approve.label')}
      subtitle={t('chat.approval.subtitle')}
      command={typeof p.command === 'string' && p.command ? p.command : undefined}
      description={typeof p.description === 'string' && p.description ? p.description : undefined}
      allowOnceLabel={t('chat.approval.once')}
      sessionLabel={t('chat.approval.session')}
      alwaysAllowLabel={t('chat.approval.always')}
      denyLabel={t('chat.approval.deny')}
      statusLabel={t('chat.approval.sending')}
      onAllowOnce={on('once')}
      onAllowSession={on('session')}
      onAlwaysAllow={on('always')}
      onDeny={on('deny')}
    />
  )
}
