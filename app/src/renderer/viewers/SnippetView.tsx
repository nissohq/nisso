import { CodeView } from './CodeView'
import { ImageView } from './ImageView'
import { useT } from '../i18n/I18nProvider'
import './viewers.css'

// Fence tags that differ from the highlighter's grammar names.
const ALIAS: Record<string, string> = {
  ts: 'typescript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python', rb: 'ruby', rs: 'rust',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', yml: 'yaml', md: 'markdown', kt: 'kotlin', htm: 'html'
}

/**
 * A chat code block in a pane tab. HTML is previewed in a sandboxed `srcdoc` frame: `allow-scripts`
 * only, never `allow-same-origin`, so it gets an opaque origin and no access to the app or `window.nisso`.
 * The frame also inherits the app's CSP, so inline scripts stay blocked; static HTML and CSS render.
 * Everything else is shown as highlighted code.
 */
export function SnippetView({ title, code, language }: { title: string; code: string; language?: string }) {
  const { t } = useT()
  const html = language === 'html' || language === 'htm'
  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-title snippet-title" title={title}>
          {title}
        </span>
        {html && <span className="snippet-note">{t('viewers.sandboxNote')}</span>}
      </div>
      {html ? (
        <iframe className="url-frame" title={title} sandbox="allow-scripts" srcDoc={code} />
      ) : (
        <div className="viewer-scroll">
          <CodeView text={code} language={language ? ALIAS[language] ?? language : undefined} />
        </div>
      )}
    </div>
  )
}

/** An image that only exists as a data URL (a kanban attachment). */
export function ImageTabView({ title, dataUrl }: { title: string; dataUrl: string }) {
  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-title" title={title}>
          {title}
        </span>
      </div>
      <div className="viewer-scroll">
        <ImageView dataUrl={dataUrl} alt={title} />
      </div>
    </div>
  )
}
