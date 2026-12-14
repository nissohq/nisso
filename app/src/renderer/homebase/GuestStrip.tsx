import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { homeWhere, useHomeView } from '../machines/store'
import './guest-strip.css'

/**
 * Above the VPS's own window (main/homebase/guest-window.ts). Shared mode (spec 2026-12-12 §10): "You are working on the VPS.
 * What you start here runs there. The bots are the same on both." · "Back to the Mac" hides the window and picks the
 * Mac, so the messaging bots and scheduled jobs come back to it (owner decision 2026-12-12). An old one-home state with the home on the VPS: the same strip; going back opens Settings › Home.
 */
export function GuestStrip({ onMoveBack }: { onMoveBack: () => void }) {
  const { t } = useT()
  const home = useHomeView()
  if (isMobile()) return null
  const shown = home.shared ? home.vpsShown : homeWhere(home) === 'vps'
  if (!shown) return null
  const down = home.vpsUp === false
  const title = down ? t('machines.strip.downTitle') : home.shared ? t('machines.strip.sharedTitle') : t('machines.strip.vpsTitle')
  const text = down ? t('machines.strip.retry') : home.shared ? t('machines.strip.sharedText') : t('machines.strip.vpsText')
  return (
    <div className={down ? 'guest-strip is-down' : 'guest-strip'} role="region" aria-label={title}>
      {!down && <span className="guest-strip-dot" aria-hidden="true" />}
      <span className="guest-strip-text">
        <b>{title}</b> {text}
      </span>
      <button
        type="button"
        className="guest-strip-btn"
        onClick={() => {
          if (home.shared) {
            home.select('mac')
            return home.showVps(false)
          }
          void Promise.resolve(window.nisso.homebaseGuestView(false)).catch(() => undefined)
          onMoveBack()
        }}
      >
        {t('machines.strip.back')}
      </button>
    </div>
  )
}
