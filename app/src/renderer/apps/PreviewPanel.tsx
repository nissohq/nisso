import { X } from 'lucide-react'
import { useEffect, useState, type CSSProperties } from 'react'
import type { PublishedAppView } from '../../shared/apps'
import { artifactTitle, type Artifact } from '../artifacts/extract'
import { artifactUrlIsLocal } from '../artifacts/ArtifactList'
import { BotAvatar } from '../bots/BotAvatar'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useNav } from '../shell/Nav'
import { botColor } from '../ui/botColor'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { dateTimeOf, dayLabel, KIND_ONE_KEY, whenLabel } from './appsUtil'
import { Thumb, useImageUrl } from './Thumb'
import { useAppActions } from './useAppActions'

const lines = (s: string, n: number): string => s.split('\n').slice(0, n).join('\n')

function Head({ label, onClose }: { label: string; onClose: () => void }) {
  const { t } = useT()
  return (
    <div className="ap-p-head">
      <span className="ap-p-kind">{label}</span>
      <button type="button" className="ap-p-x" onClick={onClose} aria-label={t('apps.panel.close')}>
        <X size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </div>
  )
}

function Who({ profile, botName, when, size = 16 }: { profile: string; botName: string; when: string; size?: number }) {
  return (
    <span className="ap-p-who">
      <BotAvatar profile={profile} label={botName} size={size} className="ap-avatar" />
      {botName} · {when}
    </span>
  )
}

/** Preview of one app: thumbnail, chips, Open, the actions list and the versions (Restore this). */
export function AppPanel({ app, botName, onClose }: { app: PublishedAppView; botName: string; onClose: () => void }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const act = useAppActions(app)
  const [vbusy, setVbusy] = useState(false)
  const [verr, setVerr] = useState<string | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  const restore = async (n: number) => {
    setVbusy(true)
    setVerr(null)
    try {
      await window.nisso.appsSetVersion(app.slug, n)
    } catch (e) {
      setVerr(errorText(e))
    } finally {
      setVbusy(false)
    }
  }
  const [allVersions, setAllVersions] = useState(false)
  const sorted = [...app.versions].sort((a, b) => b.n - a.n)
  const versions = allVersions ? sorted : sorted.slice(0, 3)
  return (
    <aside className="ap-panel" aria-label={t('apps.panel.label', { title: app.title })} style={{ ['--ap-bot' as string]: botColor(app.profile) } as CSSProperties}>
      <Head label={t(KIND_ONE_KEY.app)} onClose={onClose} />
      <div className="ap-p-body">
        <Thumb kind="app" profile={app.profile} src={app.thumbnail} className="ap-p-thumb" />
        <div className="ap-p-titles">
          {act.mode === 'rename' ? (
            <form className="ap-rename" onSubmit={(e) => { e.preventDefault(); act.submitRename() }}>
              <input className="ap-in" aria-label={t('apps.rename.label')} value={act.title} autoFocus onChange={(e) => act.setTitle(e.target.value)} />
              <button type="submit" className="btn" disabled={act.busy || !act.title.trim()}>{t('common.save')}</button>
              <button type="button" className="btn-ghost" onClick={act.cancelRename}>{t('common.cancel')}</button>
            </form>
          ) : (
            <b className="ap-p-title">{app.title}</b>
          )}
          <Who profile={app.profile} botName={botName} when={whenLabel(app.updatedAt, t, lang)} />
        </div>
        <div className="ap-p-chips">
          {act.onMac && <span className="ap-p-chip">{t('apps.chip.local')}</span>}
          {app.installed && <span className="ap-p-chip">{t('apps.chip.desktop')}</span>}
          <span className="ap-p-chip">{t('apps.versionN', { n: app.currentVersion })}</span>
        </div>
        <div className="ap-p-btns">
          <button type="button" className="btn ap-pbtn" onClick={act.open}>{t('viewers.open')}</button>
          {act.onMac && <button type="button" className="ap-pbtn" onClick={act.openInBrowser}>{t('viewers.openInBrowser')}</button>}
          {act.onMac && <button type="button" className="ap-pbtn" onClick={act.copyLink}>{t('apps.menu.copyLink')}</button>}
        </div>
        <div className="ap-p-list">
          {act.menuItems(true, { botName }).map((m) => (
            <button key={m.key} type="button" className={`ap-p-item${m.bad ? ' is-bad' : ''}${m.link ? ' is-link' : ''}`} onClick={m.run}>
              {m.label}
            </button>
          ))}
        </div>
        {act.note && (
          <p className="ap-note" role="status">
            {act.note.text}
            {act.note.reveal && <button type="button" className="btn-outline" onClick={act.reveal}>{t('docs.menu.reveal')}</button>}
          </p>
        )}
        {act.mode === 'delete' && (
          <ConfirmRow text={t('apps.confirmDelete')} onYes={act.remove} onNo={() => act.setMode('idle')} />
        )}
        {act.error && <p className="ap-error" role="alert">{act.error}</p>}
        <div className="ap-p-versions">
          <b className="ap-p-vhead">{t('apps.versions')}</b>
          {verr && <p className="ap-error" role="alert">{verr}</p>}
          <ol aria-label={t('apps.versions')}>
            {versions.map((v) => {
              const current = v.n === app.currentVersion
              return (
                <li key={v.n} className="ap-p-ver">
                  <b className="ap-p-vn">{t('apps.versionN', { n: v.n })}</b>
                  <span className="ap-p-vnote" title={dateTimeOf(v.createdAt, lang)}>
                    {dayLabel(v.createdAt, t, lang)}
                    {v.note ? `: ${v.note}` : ''}
                  </span>
                  {current ? (
                    <span className="ap-p-vact is-current">{t('apps.current')}</span>
                  ) : (
                    <button type="button" className="ap-p-vact" disabled={vbusy} onClick={() => void restore(v.n)}>{t('apps.restoreThis')}</button>
                  )}
                </li>
              )
            })}
          </ol>
          {sorted.length > 3 && (
            <button type="button" className="ap-p-more" aria-expanded={allVersions} onClick={() => setAllVersions((v) => !v)}>
              {allVersions ? t('apps.showLatest') : t('apps.showAll', { count: sorted.length })}
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}

/** The text a file preview shows: the first lines of a text file (nothing for other kinds). */
function useFileText(path: string | undefined, enabled: boolean): string | null {
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    setText(null)
    if (!path || !enabled) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.fsRead(path))
      .then((c) => {
        if (live && typeof c?.text === 'string') setText(c.text)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [path, enabled])
  return text
}

/** Preview of one artifact: picture or text, where it came from, and Open / In a new column / In Finder / Copy. */
export function ArtifactPanel({
  a,
  profile,
  botName,
  onClose,
  onOpen
}: {
  a: Artifact
  profile: string
  botName: string
  onClose: () => void
  onOpen: (newColumn: boolean) => void
}) {
  const nav = useNav()
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    setCopied(false)
    setError(null)
  }, [a.key])
  const isImage = a.kind === 'image'
  const visual = a.kind === 'html' || isImage
  const img = useImageUrl(a.path, isImage)
  const fileText = useFileText(a.path, a.kind === 'file')
  const external = a.kind === 'url' && !!a.url && !artifactUrlIsLocal(a.url)
  const text =
    a.kind === 'code' ? lines(a.code ?? '', 12)
    : a.kind === 'file' ? (fileText === null ? t('apps.panel.noTextPreview') : lines(fileText, 12))
    : a.kind === 'url' ? (external ? t('apps.panel.publicPage') : t('apps.panel.localPage'))
    : null
  const whereLabel = a.kind === 'url' ? t('apps.panel.address') : a.path ? t('apps.panel.place') : t('apps.panel.language')
  const where = a.path ?? a.url ?? a.title
  const copyValue = a.path ?? a.url ?? a.code ?? artifactTitle(a)
  const finder = !!a.path && (a.kind === 'file' || a.kind === 'image' || a.kind === 'html')
  const when = whenLabel(a.createdAt === undefined ? undefined : Math.floor(a.createdAt / 1000), t, lang)
  return (
    <aside className="ap-panel" aria-label={t('apps.panel.label', { title: artifactTitle(a) })} style={{ ['--ap-bot' as string]: botColor(profile) } as CSSProperties}>
      <Head label={t(KIND_ONE_KEY[a.kind])} onClose={onClose} />
      <div className="ap-p-body">
        {visual && <Thumb kind={a.kind} profile={profile} src={img} className="ap-p-thumb" />}
        {!visual && text !== null && <pre className="ap-p-pre">{text}</pre>}
        <div className="ap-p-titles">
          <b className="ap-p-title">{artifactTitle(a)}</b>
          <Who profile={profile} botName={botName} when={when} />
        </div>
        <div className="ap-p-info">
          {(a.sessionTitle || a.sessionId) && (
            <div className="ap-p-line">
              <span className="ap-p-key">{t('apps.panel.session')}</span>
              {a.sessionId ? (
                <button type="button" className="ap-p-val is-link" onClick={() => nav.openSession(a.sessionId!, profile)} title={t('apps.panel.openSession')}>
                  {a.sessionTitle || a.sessionId}
                </button>
              ) : (
                <span className="ap-p-val is-link">{a.sessionTitle}</span>
              )}
            </div>
          )}
          <div className="ap-p-line">
            <span className="ap-p-key">{whereLabel}</span>
            <span className="ap-p-val is-mono">{a.kind === 'code' ? a.title : where}</span>
          </div>
        </div>
        <div className="ap-p-btns">
          <button type="button" className="btn ap-pbtn" onClick={() => onOpen(false)}>{external ? t('viewers.openInBrowser') : t('viewers.open')}</button>
          {!external && <button type="button" className="ap-pbtn" onClick={() => onOpen(true)}>{t('apps.panel.newColumn')}</button>}
          {finder && (
            <button type="button" className="ap-pbtn" onClick={() => void window.nisso.revealInFinder(a.path!).catch((e) => setError(errorText(e)))}>{t('apps.panel.inFinder')}</button>
          )}
          <button
            type="button"
            className="ap-pbtn"
            onClick={() => void window.nisso.copyText(copyValue).then(() => setCopied(true)).catch((e) => setError(errorText(e)))}
          >
            {copied ? t('viewers.copied') : t('viewers.copy')}
          </button>
        </div>
        {external && <span className="ap-p-hint">{t('apps.panel.externalHint')}</span>}
        {error && <p className="ap-error" role="alert">{error}</p>}
      </div>
    </aside>
  )
}
