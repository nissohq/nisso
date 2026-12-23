import { isOnMac } from '../../mobile/platform'
import { useEffect, useState } from 'react'
import { openArtifact } from '../../artifacts/ArtifactList'
import type { Artifact } from '../../artifacts/extract'
import { useNav } from '../../shell/Nav'
import { useOptionalPaneHost } from '../../shell/PaneHost'
import { botColor } from '../../ui/botColor'
import { displayTitle, isExternal, isVisual, KIND_GLYPH, KIND_LABEL_KEYS, stamp, subOf, whereOf } from './artifactView'
import { useT } from '../../i18n/I18nProvider'

export interface ArtifactMeta {
  /** Bot that made them (the conversation's bot). */
  bot: string
  /** Creation time (ms) per message id. */
  stamps: Record<string, number | undefined>
}

/** A real thumbnail for an image artifact (read through main), or null while loading / when it cannot be read. */
function useImage(a: Artifact): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    setUrl(null)
    if (a.kind !== 'image' || !a.path || !window.nisso?.fsRead) return
    let live = true
    window.nisso
      .fsRead(a.path)
      .then((c) => live && c.kind === 'image' && c.dataUrl && setUrl(c.dataUrl))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [a.kind, a.path])
  return url
}

/** The 16:10 picture of a visual artifact: the image, or a schematic page for HTML. */
function Thumb({ a, bot, className }: { a: Artifact; bot: string; className: string }) {
  const img = useImage(a)
  return (
    <div className={`${className} ip-thumb ip-thumb-${a.kind}`} style={{ ['--thumb' as string]: botColor(bot) }}>
      {img && <img src={img} alt="" draggable={false} />}
      {a.kind === 'html' && (
        <div className="ip-skel" aria-hidden>
          <span className="ip-skel-h" />
          <span className="ip-skel-p" />
          <span className="ip-skel-tiles">
            <span />
            <span />
          </span>
          <span className="ip-skel-cta" />
        </div>
      )}
    </div>
  )
}

/** Artifacts list: HTML and images as small cards, the rest as rows. */
export function ArtifactTab({ artifacts, meta, onPick }: { artifacts: Artifact[]; meta: ArtifactMeta; onPick: (a: Artifact) => void }) {
  const { t } = useT()
  const nav = useNav()
  const host = useOptionalPaneHost()
  const pick = (a: Artifact, e: React.MouseEvent) => {
    if (e.metaKey) openArtifact(host, a, { newColumn: true })
    else onPick(a)
  }
  const visual = artifacts.filter(isVisual)
  const ORDER: Record<string, number> = { file: 0, url: 1, code: 2 } // the mock: files, links, code
  const rows = artifacts.filter((a) => !isVisual(a)).sort((x, y) => (ORDER[x.kind] ?? 9) - (ORDER[y.kind] ?? 9))
  return (
    <div className="ip-pane">
      <div className="ip-scroll ip-arts">
        {artifacts.length === 0 && <p className="ip-empty">{t('chat.artifacts.empty')}</p>}
        {artifacts.length > 0 && <h3 className="ip-group-head">{t('chat.artifacts.here')}</h3>}
        {visual.length > 0 && (
          <div className="ip-grid">
            {visual.map((a) => (
              <button key={a.key} type="button" className="ip-tile" title={a.path ?? a.url ?? a.title} onClick={(e) => pick(a, e)}>
                <Thumb a={a} bot={meta.bot} className="ip-tile-pic" />
                <span className="ip-tile-body">
                  <b>{displayTitle(a)}</b>
                  <span>
                    {meta.bot} · {stamp(meta.stamps[a.messageId])}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
        {rows.length > 0 && (
          <ul className="ip-card ip-list">
            {rows.map((a) => (
              <li key={a.key}>
                <button type="button" className="ip-row ip-art" title={a.path ?? a.url ?? a.title} onClick={(e) => pick(a, e)}>
                  <span className="ip-ico" style={{ ['--thumb' as string]: botColor(meta.bot) }} aria-hidden>
                    {KIND_GLYPH[a.kind]}
                  </span>
                  <span className="ip-main">
                    <span className="ip-art-title">{displayTitle(a)}</span>
                    <span className="ip-meta">{subOf(a, meta.bot, meta.stamps[a.messageId])}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <footer className="ip-foot">
        <button type="button" className="ip-link" onClick={() => nav.navigate('apps')}>
          {t('chat.artifacts.all')}
        </button>
      </footer>
    </div>
  )
}

function useText(a: Artifact): string | null {
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    setText(null)
    if (a.kind === 'code') return setText((a.code ?? '').split('\n').slice(0, 12).join('\n'))
    if (a.kind !== 'file' || !a.path || !window.nisso?.fsRead) return
    let live = true
    window.nisso
      .fsRead(a.path)
      .then((c) => live && typeof c.text === 'string' && setText(c.text.split('\n').slice(0, 12).join('\n')))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [a])
  return text
}

/** The preview of one artifact inside the panel, with its actions. */
export function ArtifactPreview({ artifact: a, meta, onBack }: { artifact: Artifact; meta: ArtifactMeta; onBack: () => void }) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const text = useText(a)
  const [copied, setCopied] = useState(false)
  const external = isExternal(a)
  const where = whereOf(a)
  const hasFile = (a.kind === 'file' || a.kind === 'image') && !!a.path
  const copy = () => {
    const v = a.url ?? a.path ?? a.code ?? a.title
    void navigator.clipboard?.writeText(v).then(() => setCopied(true))
  }
  const textual = !isVisual(a)
  return (
    <div className="ip-pane">
      <div className="ip-scroll ip-prev">
        <button type="button" className="ip-back" onClick={onBack}>
          ‹ {t('chat.info.artifacts')}
        </button>
        {isVisual(a) && <Thumb a={a} bot={meta.bot} className="ip-prev-pic" />}
        {textual && (
          <pre className="ip-prev-text">
            {text ?? (a.kind === 'url' ? (external ? t('chat.artifacts.public') : t('chat.artifacts.local')) : t(KIND_LABEL_KEYS[a.kind]))}
          </pre>
        )}
        <div className="ip-prev-head">
          <b>{displayTitle(a)}</b>
          <span className="ip-prev-by">
            <span className="ip-avatar ip-avatar-sm" style={{ background: botColor(meta.bot) }} aria-hidden>
              {meta.bot[0].toUpperCase()}
            </span>
            {meta.bot} · {stamp(meta.stamps[a.messageId])}
          </span>
        </div>
        <div className="ip-card ip-facts">
          <div className="ip-fact">
            <span>{where.label}</span>
            <span className="ip-fact-mono">{where.value}</span>
          </div>
        </div>
        <div className="ip-actions">
          <button type="button" className="ip-btn ip-btn-primary" onClick={() => openArtifact(host, a, { newColumn: false })}>
            {external ? t('chat.artifacts.openBrowser') : t('home.detail.open')}
          </button>
          {!external && (
            <button type="button" className="ip-btn" onClick={() => openArtifact(host, a, { newColumn: true })}>
              {t('chat.artifacts.newColumn')}
            </button>
          )}
          {hasFile && isOnMac() && (
            <button type="button" className="ip-btn" onClick={() => void window.nisso?.revealInFinder?.(a.path!)}>
              {t('chat.artifacts.finder')}
            </button>
          )}
          <button type="button" className="ip-btn" onClick={copy}>
            {copied ? t('chat.artifacts.copied') : t('chat.skill.copy')}
          </button>
        </div>
        {external && <span className="ip-note">{t('chat.artifacts.publicNote')}</span>}
      </div>
    </div>
  )
}
