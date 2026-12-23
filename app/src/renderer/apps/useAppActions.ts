import { useState } from 'react'
import type { PublishedAppView } from '../../shared/apps'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { isOnMac, isVpsView } from '../mobile/platform'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { serverAppUrl } from './open-app'
import { useT } from '../i18n/I18nProvider'
import { changeDraft } from './appsUtil'

export type AppMode = 'idle' | 'rename' | 'delete'

export interface AppMenuItem {
  key: string
  label: string
  run: () => void
  bad?: boolean
  /** The "ask the bot" entry is a link-coloured line in the preview panel. */
  link?: boolean
}

/** Everything one app can do (open, copy link, install, rename, delete, ask the bot) with its busy/error/note state. */
export function useAppActions(app: PublishedAppView) {
  const nav = useNav()
  const host = useOptionalPaneHost()
  // The VPS's page has no windows, links or programs of its own.
  const onMac = isOnMac()
  const { t } = useT()
  const [mode, setMode] = useState<AppMode>('idle')
  const [title, setTitle] = useState(app.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; reveal?: boolean } | null>(null)

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const fail = (e: unknown) => setError(errorText(e))
  const open = () => (isVpsView() ? void host?.open({ kind: 'url', url: serverAppUrl(app.slug), title: app.title }) : void window.nisso.appsOpen(app.slug).catch(fail))
  const openInBrowser = () => app.url && void window.nisso.openExternal(app.url).catch(fail)
  const copyLink = () => app.url && void window.nisso.copyText(app.url).then(() => setNote({ text: t('apps.note.linkCopied') })).catch(fail)
  const reveal = () => void run(() => window.nisso.appsReveal(app.slug))
  const toggleInstall = () =>
    void run(async () => {
      if (app.installed) {
        await window.nisso.appsUninstall(app.slug)
        setNote(null)
      } else {
        await window.nisso.appsInstall(app.slug)
        setNote({ text: t('apps.note.installed'), reveal: true })
      }
    })
  const startRename = () => {
    setTitle(app.title)
    setMode('rename')
  }
  const submitRename = () =>
    void run(async () => {
      await window.nisso.appsRename(app.slug, title)
      setMode('idle')
    })
  const cancelRename = () => {
    setMode('idle')
    setTitle(app.title)
  }
  const remove = () =>
    void run(async () => {
      await window.nisso.appsRemove(app.slug)
      setMode('idle')
    })

  /** The ⋯ menu entries. `inPanel` drops the ones the panel shows as buttons or the versions list. */
  const menuItems = (inPanel: boolean, opts: { onVersions?: () => void; botName?: string } = {}): AppMenuItem[] => [
    ...(inPanel || !onMac
      ? []
      : [
          { key: 'window', label: t('apps.menu.openWindow'), run: open },
          { key: 'browser', label: t('viewers.openInBrowser'), run: openInBrowser },
          { key: 'link', label: t('apps.menu.copyLink'), run: copyLink }
        ]),
    ...(onMac ? [{ key: 'install', label: app.installed ? t('apps.menu.uninstall') : t('apps.menu.install'), run: toggleInstall }] : []),
    ...(app.installed ? [{ key: 'reveal', label: t('docs.menu.reveal'), run: reveal }] : []),
    { key: 'ask', label: inPanel && opts.botName ? t('apps.menu.askNamed', { name: opts.botName }) : t('apps.menu.ask'), run: () => nav.openSession('', app.profile, changeDraft(app, t)), link: true },
    ...(!inPanel && opts.onVersions ? [{ key: 'details', label: t('apps.menu.details'), run: opts.onVersions }, { key: 'versions', label: t('apps.versions'), run: opts.onVersions }] : []),
    { key: 'rename', label: t('docs.menu.rename'), run: startRename },
    { key: 'delete', label: t('common.delete'), run: () => setMode('delete'), bad: true }
  ]

  return { onMac, mode, setMode, title, setTitle, busy, error, setError, note, setNote, run, open, openInBrowser, copyLink, reveal, startRename, submitRename, cancelRename, remove, menuItems }
}
