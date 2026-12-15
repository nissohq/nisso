import type { TFunction } from 'i18next'
import { useEffect, useId, useRef, useState } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { GuestView, JoinRequest } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { showBotToast } from '../../bots/actions/toast'
import { Btn } from '../ui'
import { dayText } from './dates'
import { wayKey } from './guestState'
import { approveJoin, forgetJoining, tellPartly, useJoining } from './joining'
import { PrimaryBtn, ShDialog } from './parts'
import { useArmed } from '../../ui/useArmed'
import { useAct } from './useSharing'
import './sharing.css'

const notReady = (g: GuestView | null) => g?.shares.filter((s) => s.state !== 'ready').map((s) => ({ name: s.botName, reason: s.reason })) ?? []
/** "Tess: why it does not work" of each. */
export const whyOf = (bots: { name: string; reason: string | null }[], t: TFunction): string[] => bots.map((b) => `${b.name}: ${b.reason ? errorText(b.reason) : t('sharing.share.preparingHint')}`)

/**
 * Answering a request to join: `ask`, then while approving `approving`, then `in`. `mayHide`: its screen may be out of
 * sight while it is still there, so what goes wrong is told elsewhere too.
 */
export function useJoin(request: JoinRequest | undefined, mayHide = false) {
  const { t } = useT()
  const refusal = useAct()
  const entry = useJoining().find((j) => j.id === request?.id)
  const [isIn, setIn] = useState(false)
  const [guest, setGuest] = useState<GuestView | null>(null)
  const armed = useArmed(request?.id)
  useEffect(() => setIn(false), [request?.id])
  const there = useRef(true)
  useEffect(() => {
    there.current = true
    return () => void (there.current = false)
  }, [])
  const seen = () => there.current && !mayHide

  const refuse = (then: () => void) =>
    refusal.act(async () => {
      await window.nisso.sharingAnswer(request!.id, false)
      then()
    })
  /** Goes on when its screen is left. `on`: told whether it is being approved, or was. */
  const approve = async (on?: (approving: boolean) => void) => {
    const { id, guestName } = request!
    let error: unknown
    const before = approveJoin(id, guestName, (e) => (error = e))
    on?.(true)
    const result = await before
    if (result === 'failed') {
      on?.(false)
      if (!seen()) showBotToast({ tone: 'bad', text: t('sharing.join.failed', { guest: guestName, reason: errorText(error) }) })
    }
    if (result === 'failed' || result === 'busy') return
    // Who it became, for what of theirs does not work; without it the approval stands all the same.
    const now = await Promise.resolve().then(() => window.nisso.sharingGet()).catch(() => null)
    const who = now?.guests.find((g) => g.id === result.in) ?? null
    const trouble = notReady(who)
    if (trouble.length > 0 && !seen()) {
      tellPartly(id, guestName, trouble)
      showBotToast({ tone: 'bad', text: t('sharing.join.partly', { guest: guestName, bots: whyOf(trouble, t).join(' ') }) })
    }
    setGuest(who)
    setIn(true)
  }
  const state: 'ask' | 'approving' | 'in' = isIn ? 'in' : entry?.state === 'running' ? 'approving' : 'ask'
  const error = entry?.state === 'failed' ? errorText(entry.error) : refusal.error
  return { state, guest, error, refusing: refusal.busy, canAnswer: armed && !refusal.busy && state === 'ask', approve, refuse }
}

/** The number, and who it is. */
export function JoinNumber({ request: r }: { request: JoinRequest }) {
  const { t, i18n } = useT()
  return (
    <>
      <dl className="sh-kv">
        <dt>{t('sharing.join.device')}</dt>
        <dd>{r.device}</dd>
        {r.door === 'public' ? (
          <>
            <dt>{t('sharing.join.way')}</dt>
            <dd>{t(wayKey(r))}</dd>
          </>
        ) : (
          <>
            <dt>{t('sharing.join.login')}</dt>
            <dd>{r.login}</dd>
          </>
        )}
        <dt>{t('sharing.join.gets')}</dt>
        <dd>{r.bots.join(', ')}</dd>
        <dt>{t('sharing.join.until')}</dt>
        <dd>{r.accessUntil === null ? t('sharing.guest.untilNever') : dayText(r.accessUntil, i18n.language as Lang)}</dd>
      </dl>
      <p className="sh-text">{t('sharing.join.call')}</p>
      {/* Read out digit by digit. */}
      <div className="sh-number" role="img" aria-label={[...r.number].join(' ')}>
        {r.number.replace(/(\d{3})(?=\d)/g, '$1 ')}
      </div>
    </>
  )
}

/** After approving: what they were lent and does not work yet, with why. */
export function JoinResult({ guest }: { guest: GuestView | null }) {
  const { t } = useT()
  const id = useId()
  const trouble = whyOf(notReady(guest), t)
  return (
    <>
      <p className="sh-text" role="status">
        {t('sharing.join.inDesc')}
      </p>
      {trouble.length > 0 && (
        <>
          <p id={id} className="sh-text sh-warn">
            {t('sharing.join.inTrouble')}
          </p>
          <ul className="sh-list" aria-labelledby={id}>
            {trouble.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </>
      )}
    </>
  )
}

/** `gone`: the request is not waiting any more. */
export function JoinDialog({ request, gone, onClose }: { request: JoinRequest; gone: boolean; onClose: () => void }) {
  const { t } = useT()
  const { state, guest, error, refusing, canAnswer, approve, refuse } = useJoin(request)
  const close = () => {
    if (refusing) return
    if (error) forgetJoining(request.id) // it was here to be read
    onClose()
  }
  const over = gone && state === 'ask'
  return (
    <ShDialog focusTitle title={t(state === 'in' ? 'sharing.join.in' : 'sharing.join.title', { guest: request.guestName })} onClose={close}>
      {state === 'in' ? <JoinResult guest={guest} /> : over ? <p className="sh-text">{t('sharing.join.gone')}</p> : <JoinNumber request={request} />}
      {state === 'approving' && (
        <p className="sh-text" role="status">
          {t('sharing.join.working')}
        </p>
      )}
      {error && (
        <p className="sh-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        {state === 'in' || over ? (
          <Btn onClick={close}>{t('sharing.join.done')}</Btn>
        ) : state === 'approving' ? (
          <Btn onClick={close}>{t('common.close')}</Btn>
        ) : (
          <>
            <Btn danger disabled={!canAnswer} onClick={() => refuse(onClose)}>
              {t('sharing.join.refuse')}
            </Btn>
            <PrimaryBtn disabled={!canAnswer} onClick={() => void approve()}>
              {t('sharing.join.approve')}
            </PrimaryBtn>
          </>
        )}
      </div>
    </ShDialog>
  )
}
