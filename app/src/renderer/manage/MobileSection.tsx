import type { TFunction } from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MobileDevice, MobilePairing, MobileStatus } from '../../shared/mobile'
import type { Lang } from '../../shared/i18n'
import { formatDate } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row, Switch } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { PhoneDoorRows, refusalText, usePhoneDoor } from './PhoneDoor'

/** "ABCD1234" -> "ABCD-EFGH". */
const formatCode = (c: string): string => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c)

const PAIR_POLL_MS = 2000

/** Whether the code's link leads to where a phone comes in now: a code for the one address is of no use at the other. */
const leadsThere = (p: MobilePairing, address: string | null): boolean => (address ? p.url.startsWith(`${address}/`) : !p.url.includes('/pair#'))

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
  const [code, setPairing] = useState<MobilePairing | null>(null)
  const [busy, setBusy] = useState(false)
  /** Phone access is being turned on or off, which may take until the public address is gone. */
  const [turning, setTurning] = useState<'on' | 'off' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const phoneDoor = usePhoneDoor(status, setStatus)
  const pairing = code && Date.now() <= code.expiresAt && !phoneDoor.noPairing && leadsThere(code, phoneDoor.address) ? code : null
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
    setTurning(status.enabled ? 'off' : 'on')
    setError(null)
    phoneDoor.clearError()
    setPairing(null)
    window.nisso
      .mobileSetEnabled(!status.enabled)
      .then(setStatus)
      .catch(async (e) => {
        setError(refusalText(e, t('manage.failed')))
        await window.nisso.mobileStatus().then(setStatus, () => {})
      })
      .finally(() => {
        setBusy(false)
        setTurning(null)
      })
  }

  const pair = () => {
    if (busy) return
    setBusy(true)
    setError(null)
    window.nisso
      .mobilePairStart()
      .then(setPairing)
      .catch((e) => setError(refusalText(e, t('manage.mobile.pairFailed'))))
      .finally(() => setBusy(false))
  }

  const revoke = (id: string) => {
    window.nisso
      .mobileRevoke(id)
      .then(loadDevices)
      .catch(() => setError(t('manage.failed')))
  }

  const enabled = status?.enabled ?? false
  // A live line, there also while it is empty, so that it is read out when it is not.
  const turningLine = <span role="status">{turning && t(turning === 'on' ? 'manage.mobile.turningOn' : 'manage.mobile.turningOff')}</span>
  const url = !turning && enabled ? status?.url : null
  const pairNote = phoneDoor.noPairing ?? (phoneDoor.problem || phoneDoor.isUnchecked ? t('manage.mobile.public.pairTailnet') : null)
  const via = (d: MobileDevice): string => t(d.legacy ? 'manage.mobile.via.tailscale' : 'manage.mobile.via.key')
  const shownError = error ?? (status?.error ? errorText(status.error) : null)

  if (cards) {
    return (
      <>
        <Group title={t('manage.mobile.reach')}>
          <Row label={t('manage.mobile.phone')} desc={<>{turningLine}{url}</>}>
            <Switch label={t('manage.mobile.phone')} checked={enabled} disabled={!status} isBusy={busy} onChange={toggle} />
          </Row>
          {/* Right below the switch that it is about. */}
          {shownError && (
            <Note tone="bad" role="alert">
              {shownError}
            </Note>
          )}
          <PhoneDoorRows d={phoneDoor} />
          {enabled && (
            <Row label={t('manage.mobile.pairTitle')} desc={pairNote ?? t('manage.mobile.pairDesc')}>
              <Btn onClick={pair} disabled={!!phoneDoor.noPairing} isBusy={busy}>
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
                {phoneDoor.fresh && <p className="st-note">{phoneDoor.fresh}</p>}
                {phoneDoor.address && <p className="st-note st-pair-owner">{t('manage.mobile.public.owner')}</p>}
              </div>
            </div>
          )}
          {unavailable && <Note>{t('common.unavailable')}</Note>}
        </Group>
        {devices.length > 0 && (
          <Group title={t('manage.mobile.devices')}>
            {devices.map((d) => (
              <Row key={d.id} label={d.name} desc={[sinceText(d.createdAt, t, lang), via(d), d.pushEnabled ? t('manage.mobile.pushOn') : ''].filter(Boolean).join(' · ')}>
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
          disabled={!status}
          aria-disabled={busy || undefined}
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
      <p className="muted-line">
        {turningLine}
        {url}
      </p>
      {(phoneDoor.door || phoneDoor.left || phoneDoor.error) && (
        <div className="st-card mobile-public">
          <PhoneDoorRows d={phoneDoor} />
        </div>
      )}
      {enabled && (
        <>
          <button type="button" className="btn-ghost" onClick={pair} disabled={!!phoneDoor.noPairing} aria-disabled={busy || undefined}>
            {t('manage.mobile.pairTitle')}
          </button>
          {pairNote && <p className="muted-line">{pairNote}</p>}
          {pairing && (
            <div className="mobile-pair">
              <img src={pairing.qrDataUrl} alt={t('manage.mobile.qrAlt')} width={160} height={160} />
              <p className="mobile-pair-code" aria-label={t('manage.mobile.codeLabel')}>
                {formatCode(pairing.code)}
              </p>
              <p className="muted-line">{t('manage.mobile.pairHint')}</p>
              {phoneDoor.fresh && <p className="muted-line">{phoneDoor.fresh}</p>}
              {phoneDoor.address && <p className="muted-line">{t('manage.mobile.public.owner')}</p>}
            </div>
          )}
        </>
      )}
      {devices.length > 0 && (
        <ul className="mobile-devices">
          {devices.map((d) => (
            <li key={d.id} className="settings-row">
              <span>{[d.name, via(d), d.pushEnabled ? t('manage.mobile.pushOn') : ''].filter(Boolean).join(' · ')}</span>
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
