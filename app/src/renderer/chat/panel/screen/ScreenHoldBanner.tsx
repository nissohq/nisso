// The Screen hold shown in the bot's conversation, wherever the Info panel is: while the owner holds the Mac, every
// computer_use approval of the bot is refused, so the chat says so (with the count) instead of staying silent.
import { useEffect, useState } from 'react'
import { isMobile } from '../../../mobile/platform'
import { clock } from '../browser/model'
import { useHold } from './useScreen'
import { useT } from '../../../i18n/I18nProvider'

export function ScreenHoldBanner({ profile, bot }: { profile: string; bot: string }) {
  const { t } = useT()
  const { info, setHeld } = useHold(profile)
  const [now, setNow] = useState(Date.now)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!info) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [info])
  if (!info || isMobile()) return null
  return (
    <div className="scr-banner" role="status">
      <span className="scr-pill is-ok">
        <i />
        {t('screen.hold.pill')}
      </span>
      <span className="scr-banner-text">
        {t('screen.hold.paused', { bot })}
        {info.refused > 0 ? ` · ${t('screen.hold.refused', { count: info.refused })}` : ''}
        {t('screen.hold.autoBefore')}
        <b>{clock(info.endsAt - now)}</b>
        {t('screen.hold.autoAfter')}
        {error && <span className="scr-banner-error"> {t('screen.notice.giveFailed')}</span>}
      </span>
      <button type="button" className="scr-btn is-bold" onClick={() => void setHeld(false).then(() => setError(false), () => setError(true))}>
        {t('browser.handBack')}
      </button>
    </div>
  )
}
