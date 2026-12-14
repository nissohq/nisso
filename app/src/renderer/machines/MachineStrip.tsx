import { useEffect } from 'react'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { hostOf } from '../guest/useGuest'
import { homeWhere, useHomeView } from './store'
import { useCurrentMachine, useJoinedHosts } from './useMachines'
import './machines.css'

/**
 * The strip at the top of the main area when the screen is not this Mac's own: a host's lent bots (sharing), or the
 * VPS that was picked while it did not answer. The home on the VPS has its own strip above the VPS's window
 * (homebase/GuestStrip), since that window covers this one.
 */
export function MachineStrip() {
  const { t } = useT()
  const nav = useNav()
  const home = useHomeView()
  const current = useCurrentMachine()
  const hosts = useJoinedHosts()
  const where = homeWhere(home)
  const waitingForVps = home.wantVps && where === 'mac' && !!home.vps
  const vpsBack = waitingForVps && home.vpsUp === true
  const vpsId = home.vps?.id

  // The VPS answers again: in shared mode its window comes up (the pick goes through); nothing moves either way.
  useEffect(() => {
    if (!vpsBack || !vpsId) return
    home.setWantVps(false)
    if (home.shared) home.showVps(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vpsBack, vpsId])

  if (current.startsWith('guest:')) {
    const c = hosts.find((h) => `guest:${h.id}` === current) ?? null
    return (
      <div className="mc-strip is-guest" role="region" aria-label={t('machines.strip.guestTitle', { host: hostOf(c) })}>
        <span className="mc-dot is-guest" aria-hidden="true" />
        <span className="mc-strip-text">
          <b>{t('machines.strip.guestTitle', { host: hostOf(c) })}</b> {t('machines.strip.guestText')}
        </span>
        <button type="button" className="mc-strip-btn" onClick={() => nav.navigate('home')}>
          {t('machines.strip.back')}
        </button>
      </div>
    )
  }
  if (waitingForVps && home.vpsUp === false)
    return (
      <div className="mc-strip is-down" role="status">
        <span className="mc-strip-text">
          <b>{t('machines.strip.downTitle')}</b> {t('machines.strip.retry')} {t('machines.strip.macMeanwhile')}
        </span>
        <button type="button" className="mc-strip-btn" onClick={() => home.setWantVps(false)}>
          {t('machines.strip.toMac')}
        </button>
      </div>
    )
  return null
}
