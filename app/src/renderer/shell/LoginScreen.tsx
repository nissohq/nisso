import { useState, type ReactNode } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

/** `children`: what can be used without signing in. */
export function LoginScreen({ onLogin, children }: { onLogin: () => Promise<void>; children?: ReactNode }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="login-screen">
      <div className="drag-strip" />
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setError(null)
          onLogin()
            .catch((e: unknown) => setError(errorText(e)))
            .finally(() => setBusy(false))
        }}
      >
        {t('shell.login.signIn')}
      </button>
      {error && (
        <p role="alert" className="login-error">
          {error}
        </p>
      )}
      {children}
    </div>
  )
}
