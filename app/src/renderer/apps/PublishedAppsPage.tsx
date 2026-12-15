import { AppWindow, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AdminProfile } from '../../shared/admin'
import type { PublishedAppView } from '../../shared/apps'
import { openArtifact } from '../artifacts/ArtifactList'
import type { Artifact, ArtifactKind } from '../artifacts/extract'
import { useArtifacts } from '../artifacts/useArtifacts'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { BotPicker } from '../cron/BotPicker'
import { ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects, type Membership } from '../projects/useProjects'
import { useNav } from '../shell/Nav'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { errorText } from '../ui/errorText'
import { AppCard } from './AppCard'
import { ArtifactCard, ArtifactRow, isVisual } from './ArtifactItems'
import { ARTIFACT_KINDS, KIND_LABEL_KEY } from './appsUtil'
import { AppPanel, ArtifactPanel } from './PreviewPanel'
import './apps.css'
import { botLabel, MAIN_BOT } from '../../shared/main-bot'

type View = 'all' | 'apps' | 'arts'
type KindFilter = 'all' | ArtifactKind
type By = 'kind' | 'session'

const VIEWS: [View, string][] = [['all', 'apps.view.all'], ['apps', 'apps.view.apps'], ['arts', 'apps.view.arts']]
const INTRO: Record<View, string> = {
  all: 'apps.intro.all',
  apps: 'apps.intro.apps',
  arts: 'apps.intro.arts'
}

const profileText = (p: AdminProfile): string => botLabel(p.isDefault ? MAIN_BOT : p.name, p.displayName)

/** `Published apps`: the bot-published local apps and the artifacts of the bots' conversations on one page. */
export function PublishedAppsPage() {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const nav = useNav()
  const nameOf = useBotNames()
  const [apps, setApps] = useState<PublishedAppView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  const [view, setView] = useState<View>('all')
  const [kind, setKind] = useState<KindFilter>('all')
  const [by, setBy] = useState<By>('kind')
  const [sel, setSel] = useState<string | null>(null)
  const [profile, setProfile] = useState('') // '' = every bot
  const [profiles, setProfiles] = useState<AdminProfile[]>([])
  const names = useMemo(() => (profile ? [profile] : profiles.length ? profiles.map((p) => p.name) : ['default']), [profile, profiles])
  const arts = useArtifacts(names)

  const load = useCallback(() => {
    Promise.resolve()
      .then(() => window.nisso.appsList())
      .then((a) => {
        setApps(a)
        setError(null)
      })
      .catch((e) => setError(errorText(e) || t('apps.loadFailed')))
    Promise.resolve()
      .then(() => window.nisso.appsServerStatus?.())
      .then((s) => setServerError(s?.error ? errorText(s.error) : null))
      .catch(() => undefined)
  }, [t])
  const retry = (): void => {
    Promise.resolve()
      .then(() => window.nisso.appsServerRetry())
      .catch(() => undefined)
      .then(load)
  }
  useEffect(() => {
    load()
    return window.nisso.onAppsChanged?.(load)
  }, [load])
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.adminProfiles?.())
      .then((r) => live && setProfiles(r ?? []))
      .catch(() => live && setProfiles([]))
    return () => {
      live = false
    }
  }, [])

  const { enabled: hasProjects, byId, appIn, sessionIn } = useProjects()
  const [project, setProject] = useState<ProjectChoice>('all')
  const isChosen = useProjectChoice(project)
  // Only an artifact that names its conversation can be told, and an older Nisso does not say where that comes from.
  const artIn = (a: Artifact): Membership => (a.sessionId ? sessionIn({ id: a.sessionId, profile: a.profile, origin: a.sessionOrigin === undefined ? 'unknown' : a.sessionOrigin }) : undefined)
  const items = (arts.items ?? []).filter((a) => isChosen(artIn(a)))
  const artId = (a: Artifact): string => `art:${a.sessionId ?? ''}:${a.key}`
  const shownApps = view === 'arts' ? [] : (apps ?? []).filter((a) => (!profile || a.profile === profile) && isChosen(appIn(a.slug)))
  const shownArts = view === 'apps' ? [] : items.filter((a) => kind === 'all' || a.kind === kind)
  const selApp = sel?.startsWith('app:') ? apps?.find((a) => `app:${a.slug}` === sel) : undefined
  const selArt = sel?.startsWith('art:') ? arts.items?.find((a) => artId(a) === sel) : undefined
  const select = (id: string) => setSel(id)
  const closePanel = useCallback(() => setSel(null), [])
  const open = (a: Artifact, newColumn: boolean) => (a.kind === 'file' && a.path && !newColumn ? nav.openFile(a.path) : openArtifact(host, a, { newColumn }))
  const copy = (a: Artifact) => void Promise.resolve(window.nisso.copyText(a.path ?? a.url ?? a.code ?? a.title)).catch(() => undefined)

  const sections = useMemo(() => {
    if (by === 'kind') {
      return ARTIFACT_KINDS.map((k) => ({ key: k, label: t(KIND_LABEL_KEY[k]), items: shownArts.filter((a) => a.kind === k), grid: isVisual(k) })).filter((s) => s.items.length > 0)
    }
    const out: { key: string; label: string; items: Artifact[]; grid: boolean }[] = []
    for (const a of shownArts) {
      const key = a.sessionId ?? ''
      let s = out.find((x) => x.key === key)
      if (!s) out.push((s = { key, label: a.sessionTitle || a.sessionId || t('apps.panel.session'), items: [], grid: false }))
      s.items.push(a)
    }
    return out
  }, [by, shownArts, t])

    const loading = apps === null && !error
  const nothing = apps !== null && apps.length === 0 && (view === 'apps' || (arts.items !== null && arts.items.length === 0) || arts.failed)
  const panel = selApp ? <AppPanel key={selApp.slug} app={selApp} botName={nameOf(selApp.profile)} onClose={closePanel} />
    : selArt ? <ArtifactPanel key={artId(selArt)} a={selArt} profile={selArt.profile ?? 'default'} botName={nameOf(selArt.profile ?? 'default')} onClose={closePanel} onOpen={(nc) => open(selArt, nc)} /> : null
  const count = shownApps.length + items.length

  return (
    <div className="ap-page">
      <main className="ap-main">
        <header className={hasProjects ? 'ap-head has-projects' : 'ap-head'}>
          <h1 className="ap-h1">{t('apps.title')}</h1>
          {count > 0 && <span className="ap-count" aria-label={t('apps.countLabel', { count })}>{count}</span>}
          <span className="ap-grow" />
          <ProjectFilter value={project} onChange={setProject} />
          {hasProjects ? (
            <BotPicker bots={[...(profile && !profiles.some((p) => p.name === profile) ? [{ id: profile, label: nameOf(profile) }] : []), ...profiles.map((p) => ({ id: p.name, label: profileText(p) }))]} value={profile} onChange={(id) => { setProfile(id); setSel(null) }} />
          ) : (
            <div className="ap-profile">
              <select aria-label={t('apps.profile')} value={profile} onChange={(e) => { setProfile(e.target.value); setSel(null) }}>
                <option value="">{t('apps.allBots')}</option>
                {profile && !profiles.some((p) => p.name === profile) && <option value={profile}>{nameOf(profile)}</option>}
                {profiles.map((p) => <option key={p.name} value={p.name}>{profileText(p)}</option>)}
              </select>
              <span className="ap-caret ap-profile-caret" aria-hidden="true" />
            </div>
          )}
          <div className="ap-seg" role="group" aria-label={t('docs.page.view')}>
            {VIEWS.map(([v, label]) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => { setView(v); setSel(null) }}>{t(label)}</button>
            ))}
          </div>
        </header>
        <p className="ap-intro">{t(INTRO[view])}</p>
        {view !== 'apps' && (
          <div className="ap-chips-row" role="group" aria-label={t('apps.type')}>
            {(['all', ...ARTIFACT_KINDS] as KindFilter[]).map((k) => {
              const n = k === 'all' ? items.length : items.filter((a) => a.kind === k).length
              return (
                <button key={k} type="button" className="ap-kind" aria-pressed={kind === k} onClick={() => setKind(k)}>
                  {k === 'all' ? t('apps.all') : t(KIND_LABEL_KEY[k])} <span className="ap-kind-n">{n}</span>
                </button>
              )
            })}
            <span className="ap-grow" />
            <button type="button" className="ap-by" onClick={() => setBy((b) => (b === 'kind' ? 'session' : 'kind'))}>
              {by === 'kind' ? t('apps.byKind') : t('apps.bySession')} <span className="ap-caret" aria-hidden="true" />
            </button>
          </div>
        )}
        <div className="ap-scroll">
          {error && <p className="ap-error" role="alert">{error}</p>}
          {serverError && (
            <div className="ap-banner" role="alert">
              <TriangleAlert size={16} className="ap-banner-icon" aria-hidden="true" />
              <span className="ap-banner-text">{serverError}</span>
              <button type="button" className="btn-outline ap-banner-btn" onClick={retry}>{t('apps.retry')}</button>
            </div>
          )}
          {!nothing && <ProjectUnknown choice={project} of={[...(view === 'arts' ? [] : (apps ?? []).map((a) => appIn(a.slug))), ...(view === 'apps' ? [] : (arts.items ?? []).map(artIn))]} onRetry={arts.reload} />}
          {hasProjects && !nothing && !loading && (view === 'apps' || arts.items !== null || arts.failed) && shownApps.length + shownArts.length === 0 && <p className="ap-muted">{t('projects.filter.apps')}</p>}
          {loading && <p className="ap-muted">{t('common.loading')}</p>}
          {nothing && (
            <div className="ap-empty" role="status" aria-label={t('apps.empty.label')}>
              <span className="ap-empty-icon" aria-hidden="true"><AppWindow size={26} strokeWidth={1.6} /></span>
              <p className="ap-empty-title">{t('apps.empty.title')}</p>{' '}
              <p className="ap-empty-hint">{t('apps.empty.hint')}</p>
            </div>
          )}
          {!nothing && shownApps.length > 0 && (
            <section className="ap-sec" aria-label={t('apps.view.apps')}>
              <h2 className="ap-sec-h">{t('apps.view.apps')} <span>· {shownApps.length}</span></h2>
              <div className="ap-grid">
                {shownApps.map((a) => <AppCard key={a.slug} app={a} project={byId(appIn(a.slug))?.id} selected={sel === `app:${a.slug}`} onSelect={() => select(`app:${a.slug}`)} />)}
              </div>
            </section>
          )}
          {!nothing && view !== 'apps' && arts.failed && <p className="ap-muted">{t('apps.artifactsUnavailable')}</p>}
          {!nothing && view !== 'apps' && arts.items === null && !arts.failed && <p className="ap-muted">{t('apps.artifactsLoading')}</p>}
          {!nothing && sections.map((s) => (
            <section key={s.key} className="ap-sec" aria-label={s.label}>
              <h2 className="ap-sec-h">{s.label} <span>· {s.items.length}</span></h2>
              {s.grid ? (
                <div className="ap-grid">
                  {s.items.map((a) => (
                    <ArtifactCard key={artId(a)} a={a} project={byId(artIn(a))?.id} profile={a.profile ?? 'default'} botName={nameOf(a.profile ?? 'default')} selected={sel === artId(a)} onSelect={() => select(artId(a))} onOpen={(nc) => open(a, nc)} />
                  ))}
                </div>
              ) : (
                <div className="ap-list">
                  {s.items.map((a) => (
                    <ArtifactRow key={artId(a)} a={a} project={byId(artIn(a))?.id} profile={a.profile ?? 'default'} botName={nameOf(a.profile ?? 'default')} showSession={by === 'kind'} selected={sel === artId(a)} onSelect={() => select(artId(a))} onOpen={(nc) => open(a, nc)} onCopy={() => copy(a)} />
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </main>
      {panel}
    </div>
  )
}
