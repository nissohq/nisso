import { Ellipsis } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import type { PublishedAppView } from '../../shared/apps'
import { BotAvatar } from '../bots/BotAvatar'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useBotNames } from '../hooks/useBotNames'
import { ProjectTag } from '../projects/ProjectTag'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { botColor } from '../ui/botColor'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { dateTimeOf, whenLabel } from './appsUtil'
import { Thumb } from './Thumb'
import { appTabUrl } from './open-app'
import { useAppActions } from './useAppActions'

/** The title of a card, with the project that it is in. */
export function TitleLine({ title, project }: { title: string; project?: string | null }) {
  const h2 = <h2 className="ap-title" title={title}>{title}</h2>
  return project ? (
    <div className="ap-title-line">
      {h2}
      <ProjectTag id={project} />
    </div>
  ) : h2
}

/** Clicks on these do their own thing; anywhere else on the card selects it (preview panel). */
const OWN_CLICK = 'button, a, input, textarea, form, [role="menu"], [role="group"], [role="status"], [role="alert"]'

/** One published app: thumbnail, title, note, `bot · time · version`. A click (or Enter) opens it in a pane tab; the ⋯ menu has the rest. */
export function AppCard({ app, selected = false, readOnly = false, project, onSelect }: { app: PublishedAppView; selected?: boolean; /** Only shown, as on the phone, where apps cannot be opened or changed. */ readOnly?: boolean; /** Shown beside the title. */ project?: string | null; onSelect: () => void }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nameOf = useBotNames()
  const act = useAppActions(app)
  const [menu, setMenu] = useState(false)
  const host = useOptionalPaneHost()
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setMenu(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const openTab = () => {
    if (readOnly) return
    const url = appTabUrl(app)
    if (host && url) host.open({ kind: 'url', url, title: app.title })
    else act.open()
  }
  const onCardClick = (e: ReactMouseEvent<HTMLElement>) => {
    if (act.mode !== 'idle' || menu) return
    if ((e.target as Element).closest(OWN_CLICK)) return
    openTab()
  }
  const desc = app.versions.find((v) => v.n === app.currentVersion)?.note

  const name = nameOf(app.profile)
  const cls = ['ap-card', menu ? 'is-active' : '', selected ? 'is-selected' : ''].filter(Boolean).join(' ')
  return (
    <article className={cls} aria-label={app.title} ref={root} tabIndex={readOnly ? undefined : 0} onClick={onCardClick} onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === 'Enter') { e.preventDefault(); openTab() } }} style={{ ['--ap-bot' as string]: botColor(app.profile) } as CSSProperties}>
      <div className="ap-media">
        <Thumb kind="app" profile={app.profile} src={app.thumbnail} />
        {!readOnly && <button type="button" className="ap-more" aria-label={t('docs.list.more')} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
          <Ellipsis size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>}
        {menu && (
          <div className="ap-menu" role="menu" aria-label={t('docs.list.more')}>
            {act.menuItems(false, { onVersions: onSelect }).map((m, i) => (
              <div key={m.key} className="ap-menu-row">
                {(m.key === 'install' || m.key === 'rename' || m.key === 'delete') && i > 0 && <div className="ap-menu-sep" role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  className={`ap-menu-item${m.bad ? ' is-bad' : ''}`}
                  onClick={() => {
                    setMenu(false)
                    m.run()
                  }}
                >
                  {m.label}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="ap-body">
        {act.mode === 'rename' ? (
          <form
            className="ap-rename"
            onSubmit={(e) => {
              e.preventDefault()
              act.submitRename()
            }}
          >
            <input className="ap-in" aria-label={t('apps.rename.label')} value={act.title} autoFocus onChange={(e) => act.setTitle(e.target.value)} />
            <button type="submit" className="btn" disabled={act.busy || !act.title.trim()}>{t('common.save')}</button>
            <button type="button" className="btn-ghost" onClick={act.cancelRename}>{t('common.cancel')}</button>
          </form>
        ) : (
          <TitleLine title={app.title} project={project} />
        )}
        {desc && <p className="ap-desc" title={desc}>{desc}</p>}
        <p className="ap-meta" title={dateTimeOf(app.updatedAt, lang)}>
          <BotAvatar profile={app.profile} label={name} size={18} className="ap-avatar" />
          <span className="ap-meta-text">{name} · {whenLabel(app.updatedAt, t, lang)}</span>
          <span className="ap-ver">{t('apps.versionN', { n: app.currentVersion })}</span>
          {app.installed && <span className="ap-chip">{t('apps.chip.desktop')}</span>}
        </p>
        {act.note && (
          <p className="ap-note" role="status">
            {act.note.text}
            {act.note.reveal && <button type="button" className="btn-outline" onClick={act.reveal}>{t('docs.menu.reveal')}</button>}
          </p>
        )}
        {act.mode === 'delete' && (
          <ConfirmRow
            text={t('apps.confirmDelete')}
            onYes={act.remove}
            onNo={() => act.setMode('idle')}
          />
        )}
        {act.error && <p className="ap-error" role="alert">{act.error}</p>}
      </div>
    </article>
  )
}
