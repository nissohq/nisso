import type { TFunction } from 'i18next'
import { Code, CodeXml, FileText, Globe, Image, type LucideIcon } from 'lucide-react'
import type { NewPaneTab, OpenOpts } from '../pane/store'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { dirname } from '../viewers/paths'
import { useT } from '../i18n/I18nProvider'
import type { Artifact, ArtifactKind } from './extract'
import { classifyLink, openLink, tabFor } from './links'
import type { PaneHost } from '../shell/PaneHost'

const KIND_ORDER: ArtifactKind[] = ['file', 'image', 'url', 'html', 'code']
const KIND_LABEL: Record<ArtifactKind, string> = {
  file: 'artifacts.kind.file',
  image: 'artifacts.kind.image',
  url: 'artifacts.kind.url',
  html: 'artifacts.kind.html',
  code: 'artifacts.kind.code'
}
const KIND_ICON: Record<ArtifactKind, LucideIcon> = { file: FileText, image: Image, url: Globe, html: CodeXml, code: Code }

/**
 * The pane tab an artifact opens as: files and images by path, local urls in a url tab, code as a snippet.
 * Null for a url that does not open in the pane (`classifyLink`: public pages go to the browser).
 */
export function artifactTab(a: Artifact): NewPaneTab | null {
  if ((a.kind === 'file' || a.kind === 'image') && a.path) return tabFor({ kind: 'file', path: a.path })
  if (a.kind === 'url') {
    const target = a.url ? classifyLink(a.url) : null
    return target && target.kind !== 'external' ? tabFor(target) : null
  }
  return { kind: 'snippet', title: a.title, code: a.code ?? '', language: a.language }
}

/** Opens an artifact: non-local urls go to the browser (they rarely allow framing), the rest to the pane. */
export function openArtifact(host: PaneHost | null, a: Artifact, opts: OpenOpts = {}): void {
  if (a.kind === 'url' && a.url) {
    const target = classifyLink(a.url)
    if (target) openLink(host, target, !!opts.newColumn)
    return
  }
  const tab = artifactTab(a)
  if (tab) host?.open(tab, opts)
}

/** A url that opens in the pane (a local dev server) rather than in the browser. */
export function artifactUrlIsLocal(url: string): boolean {
  const t = classifyLink(url)
  return !!t && t.kind !== 'external'
}

function sub(a: Artifact): string | null {
  if (a.path) return dirname(a.path)
  return null
}

interface Group {
  key: string
  label: string
  items: Artifact[]
}

function group(artifacts: Artifact[], by: 'kind' | 'session', t: TFunction): Group[] {
  if (by === 'kind') {
    return KIND_ORDER.map((k) => ({ key: k, label: t(KIND_LABEL[k]), items: artifacts.filter((a) => a.kind === k) })).filter((g) => g.items.length > 0)
  }
  const out: Group[] = []
  for (const a of artifacts) {
    const key = a.sessionId ?? ''
    let g = out.find((x) => x.key === key)
    if (!g) out.push((g = { key, label: a.sessionTitle || a.sessionId || t('artifacts.session'), items: [] }))
    g.items.push(a)
  }
  return out
}

/**
 * Artifacts grouped by kind (one session) or by session (Published apps). A click
 * opens the artifact (`openArtifact`: pane, Cmd+click new column; public urls in the browser) unless `onOpen` takes over.
 */
export function ArtifactList({
  artifacts,
  groupBy = 'kind',
  onOpen
}: {
  artifacts: Artifact[]
  groupBy?: 'kind' | 'session'
  onOpen?: (a: Artifact, opts: OpenOpts) => void
}) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const open = (a: Artifact, newColumn: boolean) => {
    if (onOpen) onOpen(a, { newColumn })
    else openArtifact(host, a, { newColumn })
  }
  return (
    <div className="artifact-list">
      {group(artifacts, groupBy, t).map((g) => (
        <section key={g.key} className="artifact-group">
          <h4 className="artifact-group-title">{g.label}</h4>
          <ul>
            {g.items.map((a) => {
              const Icon = KIND_ICON[a.kind]
              const detail = sub(a)
              return (
                <li key={a.key}>
                  <button type="button" className="artifact-row" title={a.path ?? a.url ?? a.title} onClick={(e) => open(a, e.metaKey)}>
                    <Icon size={16} strokeWidth={1.6} aria-hidden />
                    <span className="artifact-title">{a.title}</span>
                    {detail && <span className="artifact-sub">{detail}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}
