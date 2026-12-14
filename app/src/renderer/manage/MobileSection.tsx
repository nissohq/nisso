import type { TFunction } from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MobileDevice, MobilePairing, MobileStatus } from '../../shared/mobile'
import type { Lang } from '../../shared/i18n'
import { formatDate } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row, Switch } from '../settings/ui'
import { errorText } from '../ui/errorText'

/** "ABCD1234" -> "ABCD-EFGH". */
const formatCode = (c: string): string => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c)

const PAIR_POLL_MS = 2000

const sinceText = (ms: number, t: TFunction, lang: Lang): string => {
  const d = new Date(ms < 1e12 ? ms * 1000 : ms)
  return Number.isNaN(d.getTime()) ? '' : t('manage.mobile.since', { date: formatDate(d, lang, 'shortMonth') })
}

/** `cards`: the Settings page look (card rows, two groups); otherwise the compact section of the legacy page. */
export function MobileSection({ cards = false }: { cards?: boolean } = {}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [status, setStatus] = useState<MobileStatus | null>(null)
  const [devices, setDevices] = useState<MobileDevice[]>([])
  const [pairing, setPairing] = useState<MobilePairing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const devicesRef = useRef(devices)
  devicesRef.current = devices

  const loadDevices = useCallback(() => {
    Promise.resolve().then(() => window.nisso.mobileDevices()).then(setDevices).catch(() => {})
  }, [])

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.mobileStatus())
      .then((s) => live && setStatus(s))
      .catch(() => live && setUnavailable(true))
    loadDevices()
    return () => {
      live = false
    }
  }, [loadDevices])

  // A phone paired, was revoked or turned push on/off: refresh while this section is open.
  useEffect(() => window.nisso.onMobileDevicesChanged?.(loadDevices), [loadDevices])

  // While a code is shown, watch for the phone to pair: a longer device list replaces the code and QR.
  useEffect(() => {
    if (!pairing) return
    const before = devicesRef.current.length
    let live = true
    const timer = setInterval(() => {
      if (Date.now() > pairing.expiresAt) return clearInterval(timer)
      Promise.resolve()
        .then(() => window.nisso.mobileDevices())
        .then((list) => {
          if (!live || list.length <= before) return
          setDevices(list)
          setPairing(null)
        })
        .catch(() => {})
    }, PAIR_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [pairing])

  const toggle = () => {
    if (busy || !status) return
    setBusy(true)
    setError(null)
    setPairing(null)
    window.nisso
      .mobileSetEnabled(!status.enabled)
      .then(setStatus)
      .catch(() => setError(t('manage.failed')))
      .finally(() => setBusy(false))
  }

  const pair = () => {
    if (busy) return
    setBusy(true)
    setError(null)
    window.nisso
      .mobilePairStart()
      .then(setPairing)
      .catch(() => setError(t('manage.mobile.pairFailed')))
      .finally(() => setBusy(false))
  }

  const revoke = (id: string) => {
    window.nisso
      .mobileRevoke(id)
      .then(loadDevices)
      .catch(() => setError(t('manage.failed')))
  }

  const enabled = status?.enabled ?? false
  const shownError = error ?? (status?.error ? errorText(status.error) : null)

  if (cards) {
    return (
      <>
        <Group title={t('manage.mobile.reach')}>
          <Row label={t('manage.mobile.phone')} desc={enabled && status?.url ? status.url : undefined}>
            <Switch label={t('manage.mobile.phone')} checked={enabled} disabled={!status || busy} onChange={toggle} />
          </Row>
          {enabled && (
            <Row label={t('manage.mobile.pairTitle')} desc={t('manage.mobile.pairDesc')}>
              <Btn onClick={pair} disabled={busy}>
                {t('manage.mobile.pair')}
              </Btn>
            </Row>
          )}
          {enabled && pairing && (
            <div className="st-pair">
              <img src={pairing.qrDataUrl} alt={t('manage.mobile.qrAlt')} width={160} height={160} />
              <div>
                <p className="st-pair-code" aria-label={t('manage.mobile.codeLabel')}>
                  {formatCode(pairing.code)}
                </p>
                <p className="st-note">{t('manage.mobile.pairHint')}</p>
              </div>
            </div>
          )}
          {unavailable && <Note>{t('common.unavailable')}</Note>}
          {shownError && (
            <Note tone="bad" role="alert">
              {shownError}
            </Note>
          )}
        </Group>
        {devices.length > 0 && (
          <Group title={t('manage.mobile.devices')}>
            {devices.map((d) => (
              <Row key={d.id} label={d.name} desc={[sinceText(d.createdAt, t, lang), d.pushEnabled ? t('manage.mobile.pushOn') : ''].filter(Boolean).join(' · ')}>
                <Btn danger onClick={() => revoke(d.id)}>
                  {t('manage.mobile.revoke')}
                </Btn>
              </Row>
            ))}
          </Group>
        )}
      </>
    )
  }

  return (
    <section className="settings-sec">
      <h2 className="skill-title">{t('settings.sections.phone.label')}</h2>
      <div className="settings-row">
        <span>{t('manage.mobile.phone')}</span>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t('manage.mobile.phone')}
          disabled={!status || busy}
          className="switch settings-switch"
          onClick={toggle}
        >
          <span className="switch-knob" />
        </button>
      </div>
      {unavailable && <p className="muted-line">{t('common.unavailable')}</p>}
      {shownError && (
        <p className="muted-line" role="alert">
          {shownError}
        </p>
      )}
      {enabled && status?.url && <p className="muted-line">{status.url}</p>}
      {enabled && (
        <>
          <button type="button" className="btn-ghost" onClick={pair} disabled={busy}>
            {t('manage.mobile.pairTitle')}
          </button>
          {pairing && (
            <div className="mobile-pair">
              <img src={pairing.qrDataUrl} alt={t('manage.mobile.qrAlt')} width={160} height={160} />
              <p className="mobile-pair-code" aria-label={t('manage.mobile.codeLabel')}>
                {formatCode(pairing.code)}
              </p>
              <p className="muted-line">{t('manage.mobile.pairHint')}</p>
            </div>
          )}
        </>
      )}
      {devices.length > 0 && (
        <ul className="mobile-devices">
          {devices.map((d) => (
            <li key={d.id} className="settings-row">
              <span>
                {d.name}
                {d.pushEnabled ? ` · ${t('manage.mobile.pushOn')}` : ''}
              </span>
              <button type="button" className="btn-ghost" onClick={() => revoke(d.id)}>
                {t('manage.mobile.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
