// The editor's right panel: History (saved versions, restore, view a change) | Related (links in and out).
import { useEffect, useMemo, useState } from 'react'
import { type DocLinkRef, type DocLinks, type DocVersion } from '../../shared/docs'
import { diffUnits, splitFrontMatter, units } from '../../shared/markdown'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { authorLabel, historyVerb, historyWhen } from './format'
import { AuthorDot } from './parts'

export type PanelTab = 'history' | 'links'

interface Props {
  tab: PanelTab
  onTab(t: PanelTab): void
  onClose(): void
  path: string
  versions: DocVersion[]
  names: (n: string) => string
  preview: DocVersion | null
  onPreview(v: DocVersion | null): void
  onRestore(v: DocVersion): void
  onOpenDoc(path: string): void
  onOpenFile(path: string): void
}

export function DocPanel(p: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [links, setLinks] = useState<DocLinks | null>(null)
  useEffect(() => {
    if (p.tab !== 'links') return
    let live = true
    window.nisso
      .docLinks(p.path)
      .then((l) => live && setLinks(l))
      .catch(() => live && setLinks({ incoming: [], outgoing: [] }))
    return () => {
      live = false
    }
  }, [p.tab, p.path, p.versions])

  return (
    <aside className="dc-panel" aria-label={t('docs.panel.label')}>
      <div className="dc-panel-head">
        <div className="dc-seg" role="tablist">
          <button type="button" role="tab" aria-selected={p.tab === 'history'} className={p.tab === 'history' ? 'is-on' : ''} onClick={() => p.onTab('history')}>
            {t('docs.panel.history')}
          </button>
          <button type="button" role="tab" aria-selected={p.tab === 'links'} className={p.tab === 'links' ? 'is-on' : ''} onClick={() => p.onTab('links')}>
            {t('docs.panel.links')}
          </button>
        </div>
        <span className="dc-flex" />
        <button type="button" className="dc-icon-btn" aria-label={t('docs.panel.close')} onClick={p.onClose}>
          ×
        </button>
      </div>
      <div className="dc-panel-scroll">
        {p.tab === 'history' ? (
          <>
            {p.versions.length === 0 && <p className="dc-panel-note">{t('docs.panel.noVersions')}</p>}
            {p.versions.map((v, i) => {
              const label = v.kind === 'stash' ? t('docs.stashLabel') : authorLabel(v.author, p.names, t)
              return (
                <div key={v.id} className={`dc-hist${i === 0 ? ' is-latest' : ''}`}>
                  <AuthorDot author={v.author} label={label} size={22} />
                  <div className="dc-hist-body">
                    <div className="dc-hist-who">
                      <b>{label}</b> {historyVerb(v.author, v.kind, t)}
                    </div>
                    {v.summary && <div className="dc-hist-what">{v.summary}</div>}
                    <div className="dc-hist-when">
                      {historyWhen(v.at, t, lang)}
                      {i === 0 && v.kind !== 'stash' ? (
                        p.versions.length > 1 && (
                          <button type="button" className="dc-link" onClick={() => p.onPreview(p.preview?.id === v.id ? null : v)}>
                            {t('docs.panel.view')}
                          </button>
                        )
                      ) : (
                        <>
                          <button type="button" className="dc-link" onClick={() => p.onRestore(v)}>
                            {t('docs.panel.restore')}
                          </button>
                        </>
                      )}
                    </div>
                    {p.preview?.id === v.id && <VersionDiff path={p.path} versions={p.versions} v={v} />}
                  </div>
                </div>
              )
            })}
            <p className="dc-panel-note">{t('docs.panel.historyNote')}</p>
          </>
        ) : (
          <>
            {!links && <p className="dc-panel-note">{t('common.loading')}</p>}
            {links && (
              <>
                <LinkGroup label={t('docs.panel.incoming')} items={links.incoming} {...p} />
                <LinkGroup label={t('docs.panel.outgoing')} items={links.outgoing} {...p} />
                {links.incoming.length + links.outgoing.length === 0 && <p className="dc-panel-note">{t('docs.panel.noLinks')}</p>}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  )
}

function LinkGroup({ label, items, onOpenDoc, onOpenFile }: { label: string; items: DocLinkRef[] } & Pick<Props, 'onOpenDoc' | 'onOpenFile'>) {
  const { t } = useT()
  if (!items.length) return null
  return (
    <section className="dc-links">
      <h3 className="dc-links-title">
        {label} · {items.length}
      </h3>
      <div className="dc-links-card">
        {items.map((l) => (
          <button
            key={l.path}
            type="button"
            className={`dc-link-row${l.exists ? '' : ' is-missing'}`}
            disabled={!l.exists}
            title={l.exists ? l.path : t('docs.panel.notFound')}
            onClick={() => (l.kind === 'doc' ? onOpenDoc(l.path) : onOpenFile(l.path))}
          >
            <span className="dc-link-ico">{l.icon ?? (l.kind === 'image' ? '▧' : l.kind === 'doc' ? '¶' : '▫')}</span>
            <span className="dc-link-text">
              <b>{l.title}</b>
              <span>{l.exists ? l.sub : t('docs.panel.notFound')}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

/** What a version changed compared with the one before it. */
function VersionDiff({ path, versions, v }: { path: string; versions: DocVersion[]; v: DocVersion }) {
  const { t } = useT()
  const [texts, setTexts] = useState<[string, string] | null>(null)
  useEffect(() => {
    let live = true
    const i = versions.findIndex((x) => x.id === v.id)
    const prev = versions[i + 1]
    Promise.all([prev ? window.nisso.docVersion(path, prev.id) : Promise.resolve(''), window.nisso.docVersion(path, v.id)])
      .then(([a, b]) => live && setTexts([a ?? '', b ?? '']))
      .catch(() => live && setTexts(['', '']))
    return () => {
      live = false
    }
  }, [path, versions, v])
  const rows = useMemo(() => (texts ? diffUnits(units(splitFrontMatter(texts[0]).body), units(splitFrontMatter(texts[1]).body)).filter((r) => r.kind === 'diff') : []), [texts])
  if (!texts) return <p className="dc-panel-note">{t('common.loading')}</p>
  if (!rows.length) return <p className="dc-panel-note">{t('docs.panel.headerOnly')}</p>
  return (
    <div className="dc-vdiff">
      {rows.slice(0, 12).map((r, i) => (
        <div key={i}>
          {r.a && <div className="dc-vdiff-del">{r.a.text}</div>}
          {r.b && <div className="dc-vdiff-add">{r.b.text}</div>}
        </div>
      ))}
    </div>
  )
}
