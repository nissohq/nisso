import { useEffect, useState } from 'react'
import type { VpsSetupRequest, VpsSetupShown } from '../../shared/homebase'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { Btn, Seg } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { useVpsSetup, VpsInstallStep } from './useVpsSetup'
import { HostKeyNote, VpsProbeNotes } from './VpsFields'
import '../settings/settings.css'
import '../guest/guest.css'
import './vps-setup.css'

/** A card that has just come up or changed takes no press yet: the press may have been meant for something else. */
export const ARM_MS = 1200

/** The final stages and what they say. */
const OVER: Partial<Record<VpsSetupRequest['stage'], string>> = {
  done: 'homebase.setup.done',
  failed: 'homebase.setup.failed',
  cancelled: 'homebase.setup.cancelled',
  expired: 'homebase.setup.expired'
}

/**
 * "Set up my VPS by chatting": the owner's side. The two presses here are the only way a bot's proposal is confirmed or
 * installed; what the card shows goes back with the press, and main compares it with what it is about to use.
 */
export function VpsSetupCard() {
  const state = useVpsSetup()
  const r = state?.request
  return r ? <Card key={r.id} r={r} step={state.installing} /> : null
}

function Card({ r, step }: { r: VpsSetupRequest; step: string | null }) {
  const { t } = useT()
  const [open, setOpen] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [armed, setArmed] = useState(false)
  const [fresh, setFresh] = useState(false)
  const nameOf = useBotNames()
  const bots = r.bots.map(nameOf).join(', ')
  useEffect(() => {
    setArmed(false)
    const timer = setTimeout(() => setArmed(true), ARM_MS)
    return () => clearTimeout(timer)
  }, [r.stage, bots, open, fresh])
  // Exactly what is on the card.
  const shown: VpsSetupShown = { id: r.id, host: r.host, user: r.user, domain: r.domain, name: r.name, keyFile: r.keyFile, fingerprint: r.fingerprint, bots: r.bots }
  const act = (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(fn)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  const api = window.nisso
  const off = busy || !armed
  const primary = (label: string, fn: () => Promise<void>) => (
    <button type="button" className="st-btn gs-primary" disabled={off} onClick={() => act(fn)}>
      {label}
    </button>
  )
  const over = OVER[r.stage]
  return (
    <section className="vps-setup" role="region" aria-label={t('homebase.setup.title')}>
      <div className="vps-setup-head">
        <h2 className="vps-setup-title">{t('homebase.setup.title')}</h2>
        <button type="button" className="btn-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? 'homebase.setup.collapse' : 'homebase.setup.expand')}
        </button>
      </div>
      {open && (
        <>
          {!over && <p>{t('homebase.setup.askedBy', { bot: nameOf(r.by) })}</p>}
          <dl className="vps-setup-facts">
            {(
              [
                ['homebase.setup.host', r.host],
                ['homebase.setup.user', r.user],
                ['homebase.setup.domain', r.domain],
                ['homebase.setup.name', r.name],
                ['homebase.setup.keyFile', r.keyFile]
              ] as const
            ).map(([k, v]) =>
              v ? (
                <div key={k} style={{ display: 'contents' }}>
                  <dt>{t(k)}</dt>
                  <dd>{v}</dd>
                </div>
              ) : null
            )}
          </dl>
          {r.stage === 'confirm' && (
            <>
              <HostKeyNote hostKey={{ fingerprint: r.fingerprint, state: r.hostKey }} />
              {r.hostKey === 'known' && <p>{t('homebase.setup.known')}</p>}
              {r.hostKey === 'changed' && <p role="alert">{t('homebase.setup.changedHere')}</p>}
            </>
          )}
          {r.stage === 'checking' && <p role="status">{t('homebase.setup.check')}</p>}
          {r.stage === 'checkFailed' && <p role="status">{t('homebase.setup.checkFailed')}</p>}
          {r.probe && (r.stage === 'ready' || r.stage === 'keep') && <VpsProbeNotes probe={r.probe} />}
          {(r.stage === 'ready' || r.stage === 'keep') && (
            <>
              <p>
                {t('homebase.hostKey.label')}: <code>{r.fingerprint}</code>
              </p>
              {r.stage === 'ready' && (
                <div>
                  <b>{t('homebase.start.question')}</b>
                  <Seg label={t('homebase.start.question')} value={fresh ? 'fresh' : 'same'} onChange={(v) => setFresh(v === 'fresh')} options={[{ value: 'same', label: t('homebase.start.same') }, { value: 'fresh', label: t('homebase.start.fresh') }]} />
                </div>
              )}
              <div className="vps-setup-copy">
                {fresh && r.stage === 'ready' ? (
                  <p>{t('homebase.start.freshDesc')}</p>
                ) : (
                  <>
                    <b>{t('homebase.setup.copyTitle', { host: r.host })}</b>
                    <p>{t('homebase.setup.copyBody', { bots })}</p>
                  </>
                )}
                <p>{t('homebase.setup.copyWarn')}</p>
              </div>
            </>
          )}
          {r.stage === 'keep' && <p role="status">{t('homebase.setup.keep')}</p>}
          {r.stage === 'installing' && (
            <>
              <p role="status">{t('homebase.setup.installing')}</p>
              <VpsInstallStep step={step} />
            </>
          )}
          {over && <p role="status">{t(over)}</p>}
          {r.error && (
            <p className="gs-bad" role="alert">
              {t(`errors.${r.error.code}`, r.error.params)}
            </p>
          )}
          {error && (
            <p className="gs-bad" role="alert">
              {error}
            </p>
          )}
          {r.stage !== 'installing' && (
            <div className="vps-setup-actions">
              <Btn disabled={busy && !!over} onClick={() => void api.homebaseVpsSetupCancel(r.id).catch((e) => setError(errorText(e)))}>
                {t(over ? 'common.close' : 'common.cancel')}
              </Btn>
              {r.stage === 'confirm' && r.hostKey !== 'changed' && primary(t('homebase.hostKey.matches'), () => api.homebaseVpsSetupConfirm(shown))}
              {r.stage === 'ready' && primary(t('homebase.setup.install'), () => (fresh ? api.homebaseVpsSetupStart(shown, undefined, true) : api.homebaseVpsSetupStart(shown)))}
              {r.stage === 'keep' && (
                <>
                  <Btn disabled={off} onClick={() => act(() => api.homebaseVpsSetupStart(shown, 'vps'))}>
                    {t('homebase.shared.keepVps')}
                  </Btn>
                  <Btn disabled={off} onClick={() => act(() => api.homebaseVpsSetupStart(shown, 'mac'))}>
                    {t('homebase.shared.keepMac')}
                  </Btn>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
