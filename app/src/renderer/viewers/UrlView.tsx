import { useState } from 'react'
import { ExternalLink, RotateCw } from 'lucide-react'
import { PANE_URL } from '../artifacts/links'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'
import { serverAppOf } from '../apps/open-app'
import { ServerApp } from './ServerApp'
import './viewers.css'

/**
 * Only these load in the in-app frame (and only these the CSP frame-src allows): local pages (`PANE_URL`).
 * Never the renderer's own origin (in dev that is a localhost server, and a same-origin frame
 * with allow-scripts + allow-same-origin could reach `window.nisso`).
 */
export function frameable(url: string): boolean {
  if (!PANE_URL.test(url)) return false
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (typeof window !== 'undefined' && u.origin === window.location.origin) return false
  return u.protocol === 'https:' || u.protocol === 'http:'
}

/**
 * A local web page in a sandboxed iframe: scripts, same-origin storage and forms work, but it cannot
 * navigate the app window (no allow-top-navigation) or open windows (no allow-popups).
 * Any other URL (e.g. a tab restored from an older build) only gets a notice and the browser button:
 * nothing opens on its own.
 */
export function UrlView({ url }: { url: string }) {
  const slug = serverAppOf(url)
  return slug ? <ServerApp slug={slug} /> : <WebView url={url} />
}

function WebView({ url }: { url: string }) {
  const { t } = useT()
  const ok = frameable(url)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState<string | null>(null)

  const openOutside = () => {
    setError(null)
    void window.nisso.openExternal(url).catch((e) => setError(errorText(e)))
  }

  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-title viewer-url" title={url}>
          {url}
        </span>
        <div className="viewer-actions">
          {ok && (
            <>
              <button type="button" className="viewer-btn" aria-label={t('viewers.reload')} title={t('viewers.reload')} onClick={() => setReload((n) => n + 1)}>
                <RotateCw size={16} strokeWidth={1.6} aria-hidden="true" />
              </button>
              <button type="button" className="viewer-btn" aria-label={t('viewers.openInBrowser')} title={t('viewers.openInBrowser')} onClick={openOutside}>
                <ExternalLink size={16} strokeWidth={1.6} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
      {error && <p className="viewer-note">{error}</p>}
      {ok ? (
        <iframe
          key={reload}
          className="url-frame"
          src={url}
          title={url}
          sandbox="allow-scripts allow-same-origin allow-forms"
          referrerPolicy="no-referrer"
        />
      ) : (
        <div className="viewer-center">
          {/* The header button would repeat this one: a non-frameable page has a single, labelled action. */}
          <p className="muted-line">{t('viewers.notFrameable')}</p>
          <button type="button" className="btn" onClick={openOutside}>
            {t('viewers.openInBrowser')}
          </button>
        </div>
      )}
    </div>
  )
}
