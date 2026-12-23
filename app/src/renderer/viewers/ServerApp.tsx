import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import './viewers.css'

/** A published app of the VPS in a tab of its page: each load has a ticket of its own, which only this device can use. */
export function ServerApp({ slug }: { slug: string }) {
  const { t } = useT()
  const [title, setTitle] = useState(slug)
  const [src, setSrc] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let live = true
    setError(null)
    window.nisso.appTicket(slug).then(
      (r) => live && setSrc(r.path),
      (e) => live && (setSrc(null), setError(errorText(e)))
    )
    void window.nisso.appsList().then((l) => live && setTitle(l.find((a) => a.slug === slug)?.title ?? slug), () => undefined)
    return () => {
      live = false
    }
  }, [slug, reload])
  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-title" title={title}>{title}</span>
        <div className="viewer-actions">
          <button type="button" className="viewer-btn" aria-label={t('viewers.reload')} title={t('viewers.reload')} onClick={() => setReload((n) => n + 1)}>
            <RotateCw size={16} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error && <p className="viewer-note" role="alert">{error}</p>}
      {src && <iframe key={src} className="url-frame" src={src} title={title} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" />}
    </div>
  )
}
