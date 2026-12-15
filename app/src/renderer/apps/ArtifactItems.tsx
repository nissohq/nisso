import { Code, CodeXml, Columns2, Copy, FileText, Globe, Image, type LucideIcon } from 'lucide-react'
import type { CSSProperties } from 'react'
import { BotAvatar } from '../bots/BotAvatar'
import { artifactTitle, type Artifact, type ArtifactKind } from '../artifacts/extract'
import { ProjectTag } from '../projects/ProjectTag'
import { botColor } from '../ui/botColor'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { TitleLine } from './AppCard'
import { KIND_ONE_KEY, whenLabel } from './appsUtil'
import { Thumb, useImageUrl } from './Thumb'

const ICON: Record<ArtifactKind, LucideIcon> = { html: CodeXml, image: Image, file: FileText, url: Globe, code: Code }

/** Artifact kinds shown as picture cards; the rest are rows. */
export const isVisual = (k: ArtifactKind): boolean => k === 'html' || k === 'image'

const sec = (a: Artifact): number | undefined => (a.createdAt === undefined ? undefined : Math.floor(a.createdAt / 1000))
const style = (profile: string) => ({ ['--ap-bot' as string]: botColor(profile) }) as CSSProperties

/** A picture card (HTML artifact or image): thumbnail, title, `bot · time`. */
export function ArtifactCard({ a, profile, botName, selected, project, onSelect, onOpen }: ItemProps) {
  const { t, i18n } = useT()
  const name = artifactTitle(a)
  const src = useImageUrl(a.path, a.kind === 'image')
  return (
    <article
      className={`ap-card ap-art-card${selected ? ' is-selected' : ''}`}
      aria-label={name}
      style={style(profile)}
      onClick={(e) => (e.metaKey ? onOpen(true) : onSelect())}
    >
      <Thumb kind={a.kind} profile={profile} src={src} />
      <div className="ap-body">
        <TitleLine title={name} project={project} />
        <p className="ap-meta">
          <BotAvatar profile={profile} label={botName} size={14} className="ap-avatar" />
          <span className="ap-meta-text">{botName} · {whenLabel(sec(a), t, i18n.language as Lang)}</span>
        </p>
      </div>
    </article>
  )
}

/** A list row (file, link, code): kind icon, title, `conversation · bot · time`, hover actions. */
export function ArtifactRow({ a, profile, botName, selected, showSession, project, onSelect, onOpen, onCopy }: ItemProps & { showSession: boolean; onCopy: () => void }) {
  const { t, i18n } = useT()
  const Icon = ICON[a.kind]
  const name = artifactTitle(a)
  const kindText = t(KIND_ONE_KEY[a.kind])
  const sub = [showSession ? a.sessionTitle || a.sessionId : kindText, botName, whenLabel(sec(a), t, i18n.language as Lang)].filter(Boolean).join(' · ')
  return (
    <div
      className={`ap-row${selected ? ' is-selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={name}
      aria-pressed={selected}
      style={style(profile)}
      onClick={(e) => (e.metaKey ? onOpen(true) : onSelect())}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onSelect()
        }
      }}
    >
      <span className="ap-row-ico"><Icon size={14} strokeWidth={1.6} aria-hidden="true" /></span>
      <span className="ap-row-text">
        <span className="ap-row-title">{name}</span>
        <span className="ap-row-sub">{sub}</span>
      </span>
      {project && <ProjectTag id={project} />}
      <span className="ap-row-btns">
        <button type="button" className="ap-round" aria-label={t('apps.row.openNewColumn')} title={t('apps.row.openNewColumn')} onClick={(e) => { e.stopPropagation(); onOpen(true) }}>
          <Columns2 size={14} aria-hidden="true" />
        </button>
        <button type="button" className="ap-round" aria-label={t('viewers.copy')} title={t('viewers.copy')} onClick={(e) => { e.stopPropagation(); onCopy() }}>
          <Copy size={14} aria-hidden="true" />
        </button>
      </span>
    </div>
  )
}

interface ItemProps {
  a: Artifact
  profile: string
  botName: string
  selected: boolean
  /** That of its conversation; left out: not shown. */
  project?: string | null
  onSelect: () => void
  onOpen: (newColumn: boolean) => void
}
