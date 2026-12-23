import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import { Copy, FolderOpen } from 'lucide-react'
import type { FileContent } from '../../shared/files'
import { classifyLink, PaneLinks, type LinkTarget } from '../artifacts/links'
import { isMobile, isVpsView } from '../mobile/platform'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'
import type { Lang } from '../../shared/i18n'
import { formatNumber } from '../../shared/i18n/format'
import { Markdown } from '../ui/Markdown'
import { CodeView } from './CodeView'
import { ImageView } from './ImageView'
import { basename, dirname, resolvePath, scheme } from './paths'
import './viewers.css'

// pdf.js is big: its own chunk, loaded on the first PDF.
const PdfView = lazy(() => import('./PdfView').then((m) => ({ default: m.PdfView })))

/** `12,4 KB` / `12.4 KB` (1024-based, decimal separator of the language). */
export function formatSize(bytes: number, lang: Lang = 'en'): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${formatNumber(v, lang, { maximumFractionDigits: 1 })} ${units[u]}`
}

/** No viewer for this type: offer the default macOS app (main refuses executables and sensitive files). */
function BinaryView({ path }: { path: string }) {
  const { t } = useT()
  const [error, setError] = useState<string | null>(null)
  const mobile = isMobile()
  return (
    <div className="viewer-center">
      <p className="muted-line">{t('viewers.unsupported')}</p>
      {isVpsView() ? null : mobile ? (
        // openExternalPath opens a macOS app: Mac only.
        <button type="button" className="btn" disabled title={t('viewers.macOnly')}>
          {t('viewers.macOnly')}
        </button>
      ) : (
        <button
          type="button"
          className="btn"
          onClick={() => {
            setError(null)
            window.nisso.openExternalPath(path).catch((e) => setError(errorText(e)))
          }}
        >
          {t('viewers.open')}
        </button>
      )}
      {error && <p className="viewer-note">{error}</p>}
    </div>
  )
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic)$/i

/** An image referenced from a markdown file: local image paths (by extension) are read through main as data URLs. */
function MdImage({ dir, src, alt }: { dir: string; src?: string; alt?: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    setUrl(null)
    if (!src) return
    const s = scheme(src)
    if (s === 'data') {
      if (/^data:image\//i.test(src)) setUrl(src)
      return
    }
    if (s && s !== 'file') return // remote images: the CSP allows none
    const path = resolvePath(dir, src)
    if (!IMAGE_EXT.test(path)) return // `![](notes.md)` must not read a non-image file
    let live = true
    window.nisso
      .fsRead(path)
      .then((c) => {
        if (live && c.kind === 'image' && c.dataUrl) setUrl(c.dataUrl)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [dir, src])
  return url ? <img className="md-img" src={url} alt={alt ?? ''} /> : <span className="md-img-alt">{alt}</span>
}

export function MarkdownFile({ path, text }: { path: string; text: string }) {
  const dir = dirname(path)
  const components = useMemo<Components>(
    () => ({ img: ({ src, alt }) => <MdImage dir={dir} src={typeof src === 'string' ? src : undefined} alt={alt} /> }),
    [dir]
  )
  // Relative links resolve against the file's folder; urls are sorted like in the chat (pane or browser).
  const resolve = useCallback(
    (href: string): LinkTarget | null => {
      if (href.startsWith('#')) return null
      const s = scheme(href)
      return !s || s === 'file' ? { kind: 'file', path: resolvePath(dir, href) } : classifyLink(href)
    },
    [dir]
  )
  return (
    <div className="viewer-body-pad">
      <PaneLinks resolve={resolve}>
        <Markdown className="md-file" components={components}>
          {text}
        </Markdown>
      </PaneLinks>
    </div>
  )
}

function Body({ file }: { file: FileContent }) {
  const { t } = useT()
  const [broken, setBroken] = useState(false)
  if (file.error) return null
  if (broken) return <BinaryView path={file.path} />
  switch (file.kind) {
    case 'markdown':
      return <MarkdownFile path={file.path} text={file.text ?? ''} />
    case 'text':
    case 'html':
      return <CodeView text={file.text ?? ''} language={file.language} />
    case 'image':
      // HEIC and friends: Chromium may not decode them, then fall back to "open in the default app".
      return file.dataUrl ? <ImageView dataUrl={file.dataUrl} alt={basename(file.path)} onError={() => setBroken(true)} /> : <BinaryView path={file.path} />
    case 'pdf':
      return file.dataUrl ? (
        <Suspense fallback={<p className="viewer-note">{t('common.loading')}</p>}>
          <PdfView dataUrl={file.dataUrl} />
        </Suspense>
      ) : (
        <BinaryView path={file.path} />
      )
    default:
      return <BinaryView path={file.path} />
  }
}

/** A local file in a pane tab: header (name, size, Finder, copy path), then the viewer for its kind. */
export function FileViewer({ path }: { path: string }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [file, setFile] = useState<FileContent | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let live = true
    setFile(null)
    setLoadError(null)
    window.nisso
      .fsRead(path)
      .then((c) => {
        if (live) setFile(c)
      })
      .catch((e) => {
        if (live) setLoadError(errorText(e))
      })
    return () => {
      live = false
    }
  }, [path])

  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])

  const shown = file?.path ?? path
  const error = loadError ?? (file?.error ? errorText(file.error) : null)
  let body: ReactNode
  if (error) body = null
  else if (!file) body = <p className="viewer-note">{t('common.loading')}</p>
  else body = <Body key={file.path} file={file} />

  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-title" title={shown}>
          {basename(shown)}
        </span>
        {file && !error && <span className="viewer-size">{formatSize(file.size, lang)}</span>}
        <div className="viewer-actions">
          {isVpsView() ? null : isMobile() ? (
            <button type="button" className="viewer-btn viewer-btn-text" disabled title={t('viewers.macOnly')}>
              {t('viewers.macOnly')}
            </button>
          ) : (
            <button
              type="button"
              className="viewer-btn"
              aria-label={t('viewers.revealInFinder')}
              title={t('viewers.revealInFinder')}
              onClick={() => void window.nisso.revealInFinder(shown).catch(() => {})}
            >
              <FolderOpen size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="viewer-btn"
            aria-label={t('viewers.copy')}
            title={copied ? t('viewers.copied') : t('viewers.copy')}
            onClick={() => void window.nisso.copyText(shown).then(() => setCopied(true), () => {})}
          >
            <Copy size={16} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </div>
      {file?.truncated && !error && <p className="viewer-note viewer-note-bar">{t('viewers.truncated')}</p>}
      {error && <p className="viewer-note">{error}</p>}
      <div className="viewer-scroll">{body}</div>
    </div>
  )
}
