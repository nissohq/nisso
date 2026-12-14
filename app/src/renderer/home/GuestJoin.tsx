import { useRef } from 'react'
import type { InboxItem } from '../../shared/inbox'
import type { JoinRequest } from '../../shared/sharing-host'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { JoinNumber, JoinResult, useJoin } from '../settings/sharing/JoinDialog'
import { forgetJoining } from '../settings/sharing/joining'
import { useSharing } from '../settings/sharing/useSharing'

interface Props {
  item: InboxItem
  /** Whether it was approved here, or is being: the result is still to be read. */
  onApproving: (on: boolean) => void
  onRefused: () => void
  onClose: () => void
}

/** Someone wants to join: the number to compare and the answer to it. On the phone only where to find them. */
export function GuestJoin(props: Props) {
  const { t } = useT()
  return (
    <section className="th-msg" aria-label={t('sharing.join.title', { guest: props.item.who })}>
      <div className="th-text">{isMobile() ? <p className="sh-text">{t('sharing.join.onMac')}</p> : <Answer {...props} />}</div>
    </section>
  )
}

function Answer({ item, onApproving, onRefused, onClose }: Props) {
  const { t } = useT()
  const { overview, error: loadError, reload } = useSharing()
  const last = useRef<JoinRequest>(undefined)
  const now = overview?.requests.find((r) => r.id === item.joinRequest)
  if (now) last.current = now
  const request = last.current
  const { state, guest, error, canAnswer, approve, refuse } = useJoin(request, true)

  if (state === 'in') {
    return (
      <>
        <strong>{t('sharing.join.in', { guest: item.who })}</strong>
        <JoinResult guest={guest} />
        <div className="ia-actions">
          <button
            type="button"
            className="btn-outline"
            onClick={() => {
              if (item.joinRequest) forgetJoining(item.joinRequest) // it was here to be read
              onClose()
            }}
          >
            {t('sharing.join.done')}
          </button>
        </div>
      </>
    )
  }
  // A list that cannot be read does not say that it is over.
  if (!request || (!now && state === 'ask' && !overview?.unreadable)) {
    if (loadError) {
      return (
        <>
          <p className="login-error" role="alert">
            {loadError}
          </p>
          <div className="ia-actions">
            <button type="button" className="btn-outline" onClick={() => void reload()}>
              {t('sharing.host.again')}
            </button>
          </div>
        </>
      )
    }
    return (
      <>
        {error && (
          <p className="login-error" role="alert">
            {error}
          </p>
        )}
        <p className="sh-text">{overview && !overview.unreadable ? t('sharing.join.gone') : t('common.loading')}</p>
      </>
    )
  }
  return (
    <>
      <JoinNumber request={request} />
      {state === 'approving' && (
        <p className="sh-text" role="status">
          {t('sharing.join.working')}
        </p>
      )}
      {error && (
        <p className="login-error" role="alert">
          {error}
        </p>
      )}
      {state === 'approving' ? (
        <div className="ia-actions">
          <button type="button" className="btn-outline" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      ) : (
        <div className="ia-actions">
          <button type="button" className="btn" disabled={!canAnswer} onClick={() => void approve(onApproving)}>
            {t('sharing.join.approve')}
          </button>
          <button type="button" className="btn-outline" disabled={!canAnswer} onClick={() => refuse(onRefused)}>
            {t('sharing.join.refuse')}
          </button>
        </div>
      )}
    </>
  )
}
