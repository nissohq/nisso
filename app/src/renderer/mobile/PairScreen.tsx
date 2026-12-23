import { useEffect, useState, type ReactNode } from 'react'
import { IDENTITY } from '../../shared/identity'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { NEEDS_PAIRING_URL } from './sign-in'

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

/** A computer's browser; an iPad says it is a Mac, but has a touch screen. */
function onComputer(): boolean {
  return /^(Mac|Windows|Linux)$/.test(deviceName(navigator.userAgent)) && !(navigator.maxTouchPoints > 1)
}

/** "abcd2345" -> "ABCD-2345", also while it is typed. */
function formatCode(raw: string): string {
  const c = raw.replace(/[^0-9a-z]/gi, '').toUpperCase().slice(0, 8)
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c
}

function Head({ title, lead }: { title: string; lead: string }) {
  return (
    <header className="m-pair-head">
      <img src="/favicon.svg" alt="" width={56} height={56} />
      <h1>{title}</h1>
      <p>{lead}</p>
    </header>
  )
}

function Steps({ items }: { items: { title: string; body: ReactNode }[] }) {
  return (
    <ol className="m-pair-steps">
      {items.map((s, i) => (
        <li key={s.title}>
          <span className="m-pair-num" aria-hidden="true">
            {i + 1}
          </span>
          <div>
            <h2>{s.title}</h2>
            {s.body}
          </div>
        </li>
      ))}
    </ol>
  )
}

/** This page's address, to open it on the phone. Never a pairing code: anyone can open this page. */
function AddressCard() {
  const { t } = useT()
  const address = location.origin
  const [qr, setQr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    let live = true
    // Loaded here only: a phone never needs it.
    import('qrcode')
      .then((m) => m.toDataURL(address, { width: 336, margin: 2 }))
      .then((url) => live && setQr(url))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [address])
  return (
    <section className="m-pair-card">
      <h2>{t('mobile.pair.addressTitle')}</h2>
      {qr && <img className="m-pair-qr" src={qr} alt={t('mobile.pair.addressQr')} />}
      <p className="m-pair-address">{address}</p>
      <button type="button" className="m-btn" onClick={() => void navigator.clipboard.writeText(address).then(() => setCopied(true), () => undefined)}>
        <span role="status">{t(copied ? 'mobile.pair.copied' : 'mobile.pair.copy')}</span>
      </button>
      <p>{t('mobile.pair.addressHint')}</p>
    </section>
  )
}

/** `initialCode`: from the scanned QR's link; the owner still presses the button (an iPhone pairs from its Home Screen). */
export function PairScreen({ onPair, initialCode = '' }: { onPair: (code: string, name: string) => Promise<void>; initialCode?: string }) {
  const { t } = useT()
  const [code, setCode] = useState(() => formatCode(initialCode))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const product = IDENTITY.productName
  const submit = (): void => {
    setBusy(true)
    setError(null)
    onPair(code.replace(/-/g, ''), deviceName(navigator.userAgent))
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  const form = (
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
        value={code}
        onChange={(e) => setCode(formatCode(e.target.value))}
      />
      <button type="submit" className="m-btn m-btn-primary" disabled={busy || code.length !== 9}>
        {t('mobile.pair.submit')}
      </button>
      {error && (
        <p className="m-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
  const getCode = {
    title: t('mobile.pair.codeTitle'),
    body: (
      <>
        <p>{t('mobile.pair.codeVps', { product })}</p>
        <p>{t('mobile.pair.codeMac')}</p>
      </>
    )
  }
  const homeScreen = { title: t('mobile.pair.homeScreenTitle'), body: <p>{t('mobile.pair.homeScreenHint')}</p> }
  const foot = (
    <p className="m-pair-foot">
      {t('mobile.pair.facts')} {t('mobile.pair.power')}
    </p>
  )

  if (onComputer())
    return (
      <main className="m-pair m-pair-wide">
        <Head title={t('mobile.pair.title')} lead={t('mobile.pair.leadComputer', { product })} />
        <div className="m-pair-cols">
          <div className="m-pair-col">
            <section className="m-pair-card">
              <Steps items={[getCode, { title: t('mobile.pair.scanTitle'), body: <p>{t('mobile.pair.scanHint', { product })}</p> }, homeScreen]} />
            </section>
            <section className="m-pair-card">
              <h2>{t('mobile.pair.computerTitle')}</h2>
              {form}
            </section>
          </div>
          <AddressCard />
        </div>
        {foot}
      </main>
    )

  const enter = {
    title: t('mobile.pair.enterTitle'),
    body: (
      <>
        {initialCode && !standalone() && <p>{t('mobile.pair.linkCode', { code: formatCode(initialCode) })}</p>}
        {form}
      </>
    )
  }
  return (
    <main className="m-pair">
      <Head title={t('mobile.pair.title')} lead={t('mobile.pair.lead')} />
      <section className="m-pair-card">
        <Steps items={[...(standalone() ? [] : [homeScreen]), ...(initialCode ? [] : [getCode]), enter]} />
      </section>
      {foot}
    </main>
  )
}

const CONNECTING_MS = 6000

/** The Mac's own view of the VPS while it has no key: the Mac pairs it by itself; when that fails, what to do. */
export function ViewPairScreen({ onRetry = () => void (location.href = NEEDS_PAIRING_URL) }: { onRetry?: () => void }) {
  const { t } = useT()
  const [waiting, setWaiting] = useState(true)
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setWaiting(false), CONNECTING_MS)
    return () => clearTimeout(timer)
  }, [waiting])
  if (waiting)
    return (
      <main className="m-pair m-pair-wide" role="status">
        <Head title={t('mobile.pair.view.connecting')} lead={t('mobile.pair.view.connectingHint')} />
      </main>
    )
  return (
    <main className="m-pair m-pair-wide">
      <Head title={t('mobile.pair.view.title')} lead={t('mobile.pair.view.lead')} />
      <div>
        <button
          type="button"
          className="m-btn m-btn-primary"
          onClick={() => {
            setWaiting(true)
            onRetry()
          }}
        >
          {t('mobile.pair.view.retry')}
        </button>
      </div>
    </main>
  )
}
