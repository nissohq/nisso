import type { ConnectionView } from '../../shared/sharing-guest'
import { useT } from '../i18n/I18nProvider'
import { GuestConfirm } from './parts'
import { hostOf, neverJoined } from './useGuest'

/** Asks before a host is taken off this machine, and says what is lost with it. */
export function ForgetDialog({ connection, onClose, onGone }: { connection: ConnectionView; onClose: () => void; onGone?: () => void }) {
  const { t } = useT()
  const host = hostOf(connection)
  const ended = connection.state === 'ended'
  return (
    <GuestConfirm
      title={t(ended ? 'guest.forget.titleEnded' : 'guest.forget.title', { host })}
      yes={t(ended ? 'guest.forget.yesEnded' : 'guest.forget.yes')}
      onClose={onClose}
      onYes={async () => {
        await window.nisso.guestForget(connection.id)
        onGone?.()
      }}
    >
      {t(neverJoined(connection) ? 'guest.forget.textNever' : ended ? 'guest.forget.textEnded' : 'guest.forget.text', { host })}
    </GuestConfirm>
  )
}
