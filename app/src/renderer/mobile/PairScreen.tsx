import { useState } from 'react'
import { IDENTITY } from '../../shared/identity'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

/** The name the Mac's device list shows. */
export function deviceName(ua: string): string {
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return 'Android'
  if (/iPhone|iPod/.test(ua) || !/Macintosh|Windows|Linux/.test(ua)) return 'iPhone'
  return /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux'
}

function standalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return !!nav.standalone || !!window.matchMedia?.('(display-mode: standalone)').matches
}

/** `initialCode`: from the scanned QR's link; the owner still presses the button (an iPhone pairs from its Home Screen). */
export function PairScreen({ onPair, initialCode = '' }: { onPair: (code: string, name: string) => Promise<void>; initialCode?: string }) {
  const { t } = useT()
  const [code, setCode] = useState(initialCode)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = (): void => {
    setBusy(true)
    setError(null)
    onPair(code.replace(/-/g, '').trim().toUpperCase(), deviceName(navigator.userAgent))
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <main className="m-pair">
      <h1>{IDENTITY.productName}</h1>
      <p className="m-muted">{t('mobile.pair.title')}</p>
      {!standalone() && (
        <p className="m-hint">{t('mobile.pair.homeScreenHint')}</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <input
          className="m-input"
          aria-label={t('mobile.pair.code')}
          placeholder="XXXX-XXXX"
          autoCapitalize="characters"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          maxLength={9}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <button type="submit" className="m-btn m-btn-primary" disabled={busy || code.replace(/-/g, '').trim().length !== 8}>
          {t('mobile.pair.submit')}
        </button>
      </form>
      {error && (
        <p className="m-error" role="alert">
          {error}
        </p>
      )}
    </main>
  )
}
