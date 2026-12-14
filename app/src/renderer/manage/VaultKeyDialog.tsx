import { X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { VaultLoginInput } from '../../shared/vault'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

export type VaultDialogMode = 'new' | 'access' | 'password'

/**
 * `otp` is the 2FA secret, or null when the key has none ("No 2FA"). The password/OTP live only in this
 * dialog's state: cleared on submit and on close, never put into error messages.
 */
export interface VaultKeySubmit {
  input: VaultLoginInput
  otp: string | null
}

const TITLE_KEYS: Record<VaultDialogMode, string> = { new: 'manage.vault.newKey', access: 'manage.vault.accessTitle', password: 'manage.vault.changePassword' }

export function VaultKeyDialog({
  mode, initial, title, onSubmit, onClose
}: {
  mode: VaultDialogMode
  initial?: Partial<VaultLoginInput>
  title?: string
  onSubmit(v: VaultKeySubmit): Promise<void> | void
  onClose(): void
}) {
  const { t } = useT()
  const [label, setLabel] = useState(initial?.label ?? '')
  const [origin, setOrigin] = useState(initial?.origin ?? '')
  const [identifierType, setIdentifierType] = useState<VaultLoginInput['identifierType']>(initial?.identifierType ?? 'email')
  const [identifier, setIdentifier] = useState(initial?.identifier ?? '')
  const [password, setPassword] = useState('')
  const [otp, setOtp] = useState('')
  const [noOtp, setNoOtp] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const fixed = mode !== 'new'
  const live = useRef(true)
  const otpHelp = useId()

  const wipe = () => {
    setPassword('')
    setOtp('')
  }
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        wipe()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  useEffect(() => ref.current?.focus(), [])

  const close = () => {
    wipe()
    onClose()
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (mode === 'new' && (!origin.trim() || !identifier.trim())) return setError(t('manage.vault.dialog.errRequired'))
    if (!password) return setError(t('manage.vault.dialog.errPassword'))
    if (!noOtp && !otp.trim()) return setError(t('manage.vault.dialog.errOtp'))
    const input: VaultLoginInput = {
      label: label.trim() || origin.trim(), origin: origin.trim(), identifierType, identifier: identifier.trim(), password,
      ...(!noOtp ? { otp: otp.trim() } : {})
    }
    const value: VaultKeySubmit = { input, otp: noOtp ? null : otp.trim() }
    setBusy(true)
    setError(null)
    wipe() // the secret leaves the dialog state the moment it is handed over
    try {
      await onSubmit(value)
    } catch (err) {
      if (live.current) setError(errorText(err) || t('manage.failed'))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  return (
    <div className="cd-backdrop" role="presentation">
      <div className="cd vault-dlg" role="dialog" aria-modal="true" aria-label={title ?? t(TITLE_KEYS[mode])} tabIndex={-1} ref={ref}>
        <div className="cd-head">
          <h1>{title ?? t(TITLE_KEYS[mode])}</h1>
          <button type="button" className="cd-x" aria-label={t('common.close')} onClick={close}>
            <X size={16} aria-hidden />
          </button>
        </div>
        <form className="cd-body" onSubmit={submit} autoComplete="off">
          {mode === 'new' && (
            <label className="cd-field">
              <span className="cd-lab">{t('manage.vault.dialog.label')}</span>
              <input className="cd-inp" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('manage.vault.dialog.labelPlaceholder')} />
            </label>
          )}
          <label className="cd-field">
            <span className="cd-lab">{t('manage.vault.dialog.origin')}</span>
            <input className="cd-inp" value={origin} readOnly={fixed} onChange={(e) => setOrigin(e.target.value)} placeholder={t('manage.vault.dialog.originPlaceholder')} />
          </label>
          {mode === 'new' && (
            <label className="cd-field">
              <span className="cd-lab">{t('manage.vault.dialog.identifierType')}</span>
              <select className="cd-inp" value={identifierType} onChange={(e) => setIdentifierType(e.target.value as VaultLoginInput['identifierType'])}>
                <option value="email">{t('manage.vault.dialog.email')}</option>
                <option value="username">{t('manage.vault.dialog.username')}</option>
                <option value="phone">{t('manage.vault.dialog.phone')}</option>
              </select>
            </label>
          )}
          <label className="cd-field">
            <span className="cd-lab">{t('manage.vault.dialog.identifier')}</span>
            <input className="cd-inp" value={identifier} readOnly={fixed} onChange={(e) => setIdentifier(e.target.value)} />
          </label>
          <label className="cd-field">
            <span className="cd-lab">{t('manage.vault.dialog.password')}</span>
            <input className="cd-inp" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="cd-field">
            <span className="cd-lab">{t('manage.vault.dialog.otp')}</span>
            <input
              className="cd-inp" type="password" autoComplete="off" value={otp} disabled={noOtp} aria-describedby={otpHelp}
              onChange={(e) => setOtp(e.target.value)}
            />
          </label>
          <span id={otpHelp} className="muted-line vault-note">{t('manage.vault.dialog.otpHelp')}</span>
          <label className="vault-check">
            <input
              type="checkbox"
              checked={noOtp}
              onChange={(e) => {
                setNoOtp(e.target.checked)
                if (e.target.checked) setOtp('')
              }}
            />
            {t('manage.vault.dialog.noOtp')}
          </label>
          {error && (
            <p className="muted-line" role="alert">
              {error}
            </p>
          )}
          <div className="skill-actions">
            <button type="submit" className="btn" disabled={busy}>
              {t('common.save')}
            </button>
            <button type="button" className="btn-ghost" onClick={close}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
