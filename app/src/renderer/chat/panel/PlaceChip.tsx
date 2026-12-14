import { useEffect, useState } from 'react'
import type { WorkPlace } from '../../../shared/screen'
import { openInfoTab } from './infoTab'
import { onPlaceChanged } from './placeEvents'
import { PLACE_LABEL_KEYS } from './places'
import { useT } from '../../i18n/I18nProvider'

/**
 * The ◍ chip in the composer bar: where this bot works ("Where it works"). Read-only this round (the toolset is
 * per profile, there is no per-conversation override); a click opens the Screen tab, where the menu is.
 */
export function PlaceChip({ profile, sessionKey }: { profile: string; sessionKey: string | null }) {
  const { t } = useT()
  const [place, setPlace] = useState<WorkPlace | null>(null)
  useEffect(() => {
    let live = true
    const read = () => {
      try {
        void window.nisso?.screenGetPlace?.(profile).then(
          (p) => live && setPlace(p),
          () => {}
        )
      } catch {
        /* the Screen lane's handler is not there */
      }
    }
    setPlace(null)
    read()
    const off = onPlaceChanged((p) => p === profile && read())
    window.addEventListener('focus', read)
    return () => {
      live = false
      off()
      window.removeEventListener('focus', read)
    }
  }, [profile])
  if (!place) return null
  const label = t(PLACE_LABEL_KEYS[place])
  const text = (
    <>
      <span aria-hidden>◍</span> {label}
    </>
  )
  if (!sessionKey) {
    return (
      <span className="composer-place" title={t('screen.placeLabel')}>
        {text}
      </span>
    )
  }
  return (
    <button type="button" className="composer-place" aria-label={t('screen.placeAria', { place: label })} title={t('screen.placeLabel')} onClick={() => openInfoTab(sessionKey, 'screen')}>
      {text}
    </button>
  )
}
