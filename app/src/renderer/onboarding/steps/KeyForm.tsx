import { useEffect, useState } from 'react'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import type { Saved } from './ModelChoices'

/** A provider's API key: typed or pasted, checked, saved. The key lives only in this component's state. */
export function KeyForm({ target, save, onBusy, onStart, onSaved, setError }: {
  target: { provider: string; name: string; keyUrl: string | null }
  save: (provider: string, key: string) => Promise<Saved>
  onBusy?: (busy: boolean) => void
  onStart?: () => void
  onSaved: (s: Saved) => void
  setError: (e: string | null) => void
}) {
  const { t } = useT()
  const [key, setKey] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => () => setKey(''), [])

  const run = async () => {
    if (!key.trim() || saving) return
    setSaving(true)
    onBusy?.(true)
    onStart?.()
    try {
      onSaved(await save(target.provider, key))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setKey('')
      setSaving(false)
      onBusy?.(false)
    }
  }

  return (
    <div className="bc-field ob-field">
      <label className="bc-label" htmlFor="ob-key">
        {t('onboarding.model.keyLabel', { name: target.name })}
      </label>
      <div className="bc-field-row">
        <input
          id="ob-key"
          className="bc-input is-mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void run()
          }}
        />
        <button
          type="button"
          className="bc-side"
          onClick={() =>
            void Promise.resolve()
              .then(() => navigator.clipboard.readText())
              .then((v) => setKey(v))
              .catch(() => undefined)
          }
        >
          {t('onboarding.model.paste')}
        </button>
      </div>
      <div className="ob-row">
        <button type="button" className="bc-btn is-primary is-sm" onClick={() => void run()} disabled={saving || !key.trim()}>
          {saving ? t('onboarding.model.saving') : t('onboarding.model.save')}
        </button>
        {target.keyUrl ? (
          <button type="button" className="bc-btn is-link is-sm" onClick={() => void window.nisso.openExternal(target.keyUrl as string)}>
            {t('onboarding.model.whereKey')}
          </button>
        ) : null}
      </div>
    </div>
  )
}
