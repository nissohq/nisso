import { useEffect, useRef, useState } from 'react'
import type { WorkPlace } from '../../../shared/screen'
import { notifyPlaceChanged, onPlaceChanged } from './placeEvents'
import { PlaceGrid } from './PlaceGrid'
import './placeSettings.css'
import { useT } from '../../i18n/I18nProvider'
import { useBotNames } from '../../hooks/useBotNames'

/**
 * The bot's standing browser / "Where it works" settings, one card: "Use the browser" (browser toolset +
 * browser.cdp_url, via `browserSetEnabled`) and where the bot works (`screenSetPlace`, which maps to toolsets).
 * Self-contained: the bot page mounts it with `<BotPlaceSettings profile={…} />` in its Tools section.
 */
export function BotPlaceSettings({ profile }: { profile: string }) {
  const { t } = useT()
  const nameOf = useBotNames()
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [place, setPlace] = useState<WorkPlace | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const gen = useRef(0)

  useEffect(() => {
    const g = ++gen.current
    setEnabled(null)
    setPlace(null)
    setError(null)
    const api = window.nisso
    const readPlace = () =>
      void api
        .screenGetPlace(profile)
        .then((p) => g === gen.current && setPlace(p))
        .catch(() => {})
    void api
      .browserState(profile)
      .then((b) => g === gen.current && setEnabled(b.enabled))
      .catch(() => g === gen.current && setEnabled(false))
    readPlace()
    return onPlaceChanged((p) => p === profile && readPlace())
  }, [profile])

  const flip = () => {
    if (busy || enabled == null) return
    const g = gen.current
    const next = !enabled
    setBusy(true)
    setError(null)
    setEnabled(next)
    window.nisso
      .browserSetEnabled(profile, next)
      .then((b) => {
        if (g !== gen.current) return
        setEnabled(b.enabled)
        return window.nisso.screenGetPlace(profile).then((p) => {
          if (g !== gen.current) return
          setPlace(p)
          notifyPlaceChanged(profile)
        })
      })
      .catch(() => {
        if (g !== gen.current) return
        setEnabled(!next)
        setError(t('screen.failRetry'))
      })
      .finally(() => g === gen.current && setBusy(false))
  }

  const pick = (next: WorkPlace) => {
    if (busy || next === place) return
    const g = gen.current
    const prev = place
    setBusy(true)
    setError(null)
    setPlace(next)
    window.nisso
      .screenSetPlace(profile, next)
      .then((applied) => {
        if (g !== gen.current) return
        setPlace(applied)
        notifyPlaceChanged(profile)
        return window.nisso.browserState(profile).then((b) => g === gen.current && setEnabled(b.enabled))
      })
      .catch(() => {
        if (g !== gen.current) return
        setPlace(prev)
        setError(t('screen.failRetry'))
      })
      .finally(() => g === gen.current && setBusy(false))
  }

  return (
    <div className="bps">
      <div className="bps-row">
        <span className="bps-text">
          <span className="bps-title">{t('browser.use')}</span>
          <span className="bps-desc">{enabled ? t('browser.hint.own', { bot: nameOf(profile) }) : t('browser.hint.off', { bot: nameOf(profile) })}</span>
        </span>
        <button type="button" role="switch" aria-checked={!!enabled} aria-label={t('browser.use')} disabled={busy || enabled == null} className="switch" onClick={flip}>
          <span className="switch-knob" />
        </button>
      </div>
      <div className="bps-place">
        <span className="bps-title">{t('screen.placeLabel')}</span>
        <PlaceGrid place={place} onPick={pick} disabled={busy || place == null} />
      </div>
      {error && (
        <p className="bps-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
