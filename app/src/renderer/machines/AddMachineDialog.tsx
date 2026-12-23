import { Dialog as Radix } from 'radix-ui'
import { X } from 'lucide-react'
import { useState } from 'react'
import type { AddVpsInput } from '../../shared/homebase'
import { useT } from '../i18n/I18nProvider'
import { useSharingAvailable } from '../hooks/useSharingAvailable'
import { Btn, Note } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { EMPTY_VPS_FORM, useVpsProbe, VpsFields, vpsFormReady, vpsInput } from '../homebase/VpsFields'
import { KeepDialog, needsKeep } from '../homebase/GatewayPlaces'
import { useHomeView } from './store'
import '../guest/guest.css'

type Tab = 'vps' | 'join'

/**
 * "Add a machine": the user's own VPS (the same install as Settings › Home › Add a VPS, `homebaseAddVps`) or a
 * host's invite (the same join as Settings › Sharing, `guestJoin`; the wait for the host follows in WaitDialog).
 */
export function AddMachineDialog({ onClose, onJoined, onAdded, initial = 'vps' }: { onClose: () => void; onJoined: (id: string) => void; onAdded: (fresh: boolean) => void; initial?: Tab }) {
  const { t } = useT()
  const [tab, setTab] = useState<Tab>(initial)
  const [busy, setBusy] = useState(false)
  const close = () => !busy && onClose()
  return (
    <Radix.Root open onOpenChange={(o) => !o && close()}>
      <Radix.Portal>
        <Radix.Overlay className="st-dialog-backdrop">
          <Radix.Content className="st-dialog mc-dialog" aria-describedby={undefined} onInteractOutside={(e) => e.preventDefault()}>
            <div className="mc-dialog-head">
              <Radix.Title className="st-dialog-title mc-dialog-title">{t('machines.addDialog.title')}</Radix.Title>
              <button type="button" className="mc-x" aria-label={t('common.close')} disabled={busy} onClick={close}>
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="mc-tabs" role="tablist" aria-label={t('machines.addDialog.title')}>
              {(
                [
                  ['vps', t('machines.addDialog.tabVps')],
                  ['join', t('machines.addDialog.tabJoin')]
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" role="tab" id={`mc-tab-${id}`} aria-controls={`mc-panel-${id}`} aria-selected={tab === id} className="mc-tab" disabled={busy && tab !== id} onClick={() => setTab(id)}>
                  {label}
                </button>
              ))}
            </div>
            <div role="tabpanel" id={`mc-panel-${tab}`} aria-labelledby={`mc-tab-${tab}`} className="mc-panel">
              {tab === 'vps' ? <VpsTab busy={busy} setBusy={setBusy} onCancel={close} onAdded={onAdded} /> : <JoinTab busy={busy} setBusy={setBusy} onCancel={close} onJoined={onJoined} />}
            </div>
          </Radix.Content>
        </Radix.Overlay>
      </Radix.Portal>
    </Radix.Root>
  )
}

interface TabProps {
  busy: boolean
  setBusy: (b: boolean) => void
  onCancel: () => void
}

function VpsTab({ busy, setBusy, onCancel, onAdded }: TabProps & { onAdded: (fresh: boolean) => void }) {
  const { t } = useT()
  const { info, vps } = useHomeView()
  const [form, setForm] = useState<AddVpsInput>({ ...EMPTY_VPS_FORM })
  const [error, setError] = useState<string | null>(null)
  const [askKeep, setAskKeep] = useState(false)
  const probe = useVpsProbe(form)
  if (info && info.mode !== 'builtin') return <Note>{t('machines.addDialog.vpsUnavailable')}</Note>
  if (vps) return <Note>{t('machines.addDialog.vpsExists', { name: vps.name })}</Note>
  const submit = (keep?: 'mac' | 'vps') => {
    if (busy || !vpsFormReady(form)) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(async () => {
        if (probe.needed) {
          await probe.run()
          return false
        }
        await window.nisso.homebaseAddVps({ ...vpsInput(form), ...probe.confirmed, ...(keep ? { keep } : {}) })
        return true
      })
      .then(
        (added) => {
          // The check only: its result is on screen, the next press installs.
          if (!added) return setBusy(false)
          // The auth key leaves the renderer's state as soon as the install is done.
          setForm({ ...EMPTY_VPS_FORM })
          setBusy(false)
          onAdded(form.fresh === true)
        },
        (e: unknown) => {
          setBusy(false)
          probe.failed(e)
          // §13.1: the VPS already holds bots (nothing changed yet): ask whose stay, then add again.
          if (needsKeep(e)) setAskKeep(true)
          else setError(errorText(e))
        }
      )
  }
  return (
    <form
      className="mc-form"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <p className="st-dialog-body">{t(form.transport === 'tailnet' ? 'machines.addDialog.vpsIntro' : 'machines.addDialog.vpsIntroHttps')}</p>
      <VpsFields form={form} onChange={setForm} disabled={busy} probe={probe} />
      {form.fresh !== undefined && (
        <div className="mc-steps">
          <b>{t('machines.addDialog.stepsTitle')}</b>
          <span>{t('machines.addDialog.step1')}</span>
          <span>{t('machines.addDialog.step2')}</span>
          <span>{t(form.fresh ? 'machines.addDialog.step3Fresh' : 'machines.addDialog.step3')}</span>
        </div>
      )}
      {error && (
        <p className="gs-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Btn>
        {form.fresh !== undefined && (
          <button type="submit" className="st-btn gs-primary" disabled={busy || !vpsFormReady(form)}>
            {t(probe.label(busy))}
          </button>
        )}
      </div>
      {askKeep && (
        <KeepDialog
          onCancel={() => setAskKeep(false)}
          onPick={(keep) => {
            setAskKeep(false)
            submit(keep)
          }}
        />
      )}
    </form>
  )
}

function JoinTab({ busy, setBusy, onCancel, onJoined }: TabProps & { onJoined: (id: string) => void }) {
  const { t } = useT()
  const mayJoin = useSharingAvailable()
  const [invite, setInvite] = useState('')
  const [error, setError] = useState<string | null>(null)
  if (!mayJoin) return <Note>{t('machines.addDialog.joinUnavailable')}</Note>
  const join = () => {
    if (busy || !invite.trim()) return
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.guestJoin(invite))
      .then(
        (c) => {
          setBusy(false)
          setInvite('')
          onJoined(c.id)
        },
        (e: unknown) => {
          setError(errorText(e))
          setBusy(false)
        }
      )
  }
  return (
    <form
      className="mc-form"
      onSubmit={(e) => {
        e.preventDefault()
        join()
      }}
    >
      <p className="st-dialog-body">{t('machines.addDialog.joinIntro')}</p>
      <label className="st-dialog-body" htmlFor="mc-invite">
        {t('machines.addDialog.code')}
      </label>
      <input id="mc-invite" className="st-field mc-invite" value={invite} autoComplete="off" spellCheck={false} disabled={busy} onChange={(e) => setInvite(e.target.value)} />
      {error && (
        <p className="gs-bad" role="alert">
          {error}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Btn>
        <button type="submit" className="st-btn gs-primary" disabled={busy || !invite.trim()}>
          {busy ? t('guest.join.busy') : t('guest.join.join')}
        </button>
      </div>
    </form>
  )
}
