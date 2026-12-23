import { useT } from '../i18n/I18nProvider'
import { isOnMac } from '../mobile/platform'
import { homeWhere, useHomeView } from '../machines/store'
import './guest-strip.css'

/**
 * Above the VPS's own window in an old one-home state with the home on the VPS: going back opens Settings › Home. In
 * shared mode the sidebar says which machine is on screen (VpsShell).
 */
export function GuestStrip({ onMoveBack }: { onMoveBack: () => void }) {
  const { t } = useT()
  const home = useHomeView()
  if (!isOnMac() || home.shared || homeWhere(home) !== 'vps') return null
  const down = home.vpsUp === false
  const title = t(down ? 'machines.strip.downTitle' : 'machines.strip.vpsTitle')
  return (
    <div className={down ? 'guest-strip is-down' : 'guest-strip'} role="region" aria-label={title}>
      {!down && <span className="guest-strip-dot" aria-hidden="true" />}
      <span className="guest-strip-text">
        <b>{title}</b> {t(down ? 'machines.strip.retry' : 'machines.strip.vpsText')}
      </span>
      <button
        type="button"
        className="guest-strip-btn"
        onClick={() => {
          void Promise.resolve(window.nisso.homebaseGuestView(false)).catch(() => undefined)
          onMoveBack()
        }}
      >
        {t('machines.strip.back')}
      </button>
    </div>
  )
}
