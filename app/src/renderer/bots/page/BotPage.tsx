import { useCallback, useEffect, useMemo, useState } from 'react'
import { BOT_SECTION_LABEL_KEYS, type BotSection } from '../../../shared/bots'
import { ManagedProfileContext } from '../../manage/ManagedProfile'
import { UnsavedEditsContext, useUnsavedEditsState } from '../../manage/UnsavedEdits'
import { useNav } from '../../shell/Nav'
import { writeJson } from '../../sessions/lastSession'
import { BotHeader } from './BotHeader'
import { rememberSection, sectionFor } from './botSection'
import { SectionNav, type NavDot } from './SectionNav'
import { resumeBot } from '../actions/PauseFlow'
import { ConversationsSection } from './sections/ConversationsSection'
import { RunsSection } from './sections/RunsSection'
import { OverviewSection } from './sections/OverviewSection'
import { SettingsSection } from './sections/SettingsSection'
import { UsageSection } from './sections/UsageSection'
import { useBotOverview } from '../overview/useBotOverview'
import { useLifecycleMap, useBotMeta } from './useBotMeta'
import '../../settings/settings.css'
import './bot-page.css'
import { useT } from '../../i18n/I18nProvider'

const BOT_KEY = 'nisso.lastBot'

/** The page of one bot: header, left section nav and the section. */
export function BotPage({ name }: { name: string }) {
  const { t } = useT()
  const nav = useNav()
  const { map, reload: reloadLife } = useLifecycleMap()
  const meta = useBotMeta(name, map)
  const [section, setSection] = useState<BotSection>(() => sectionFor(name, nav.botSection))
  const [counts, setCounts] = useState<Partial<Record<BotSection, number>>>({})
  const unsaved = useUnsavedEditsState()
  const ctx = useMemo(() => ({ profile: name, setProfile: () => {} }), [name])
  const overview = useBotOverview(name)

  useEffect(() => {
    setSection(sectionFor(name, nav.botSection))
    writeJson(BOT_KEY, name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, nav.botSection])

  useEffect(() => {
    let live = true
    setCounts({})
    const put = (k: BotSection, n: number) => live && setCounts((c) => ({ ...c, [k]: n }))
    Promise.resolve()
      .then(() => window.nisso.sessions({ profile: name }))
      .then((r) => Array.isArray(r) && put('conversations', r.length))
      .catch(() => {})
    Promise.resolve()
      .then(() => window.nisso.sessions({ profile: name, automatic: true }))
      .then((r) => Array.isArray(r) && put('runs', r.length))
      .catch(() => {})
    Promise.resolve()
      // The same list the section shows (CronTab: every job, filtered to this bot), so the two numbers agree.
      .then(() => window.nisso.cronJobs('all'))
      .then((r) => Array.isArray(r) && put('cron', r.filter((j) => (j.profile || 'default') === name).length))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [name])

  const select = useCallback(
    (s: BotSection) => {
      if (s === section) return
      if (unsaved.dirty && !window.confirm(t('bots.page.discardUnsaved'))) return
      setSection(s)
      rememberSection(name, s)
      nav.openBot(name, s)
    },
    [section, unsaved.dirty, name, nav]
  )

  const keyMissing = overview.data?.reaches.some((r) => r.kind === 'toolsets' && r.badge?.tone === 'warn')
  const dots: Partial<Record<BotSection, NavDot>> = {
    ...(keyMissing ? { tools: 'warn' as const } : {}),
    ...(overview.data?.setup?.some((s) => !s.done && s.section === 'personality') ? { personality: 'accent' as const } : {}),
    ...(meta.group === 'asleep' ? { messaging: 'dim' as const } : {})
  }

  // The same resume as the ⋯ menu: toast (or the honest error), the lifecycle event for every view, the pause toast gone.
  const resume = () => resumeBot({ name, displayName: meta.displayName }, reloadLife)

  const content = () => {
    switch (section) {
      case 'overview':
        return <OverviewSection meta={meta} onSection={select} onResume={() => void resume()} conversations={counts.conversations} />
      case 'conversations':
        return <ConversationsSection key="conversations" bot={name} displayName={meta.displayName} />
      case 'runs':
        return <RunsSection key="runs" bot={name} displayName={meta.displayName} />
      case 'usage':
        return <UsageSection profile={name} displayName={meta.displayName} />
      default:
        return <SettingsSection section={section} meta={meta} onReloadLife={reloadLife} />
    }
  }

  if (meta.loaded && !meta.known) {
    return (
      <div className="bp">
        <button type="button" className="bp-back bp-back-pad" onClick={() => nav.navigate('bots')}>
          ‹ {t('bots.list.title')}
        </button>
        <p className="muted-line sess-note">{meta.unavailable ? t('bots.page.unavailable') : t('bots.list.noMatch')}</p>
      </div>
    )
  }

  return (
    <ManagedProfileContext.Provider value={ctx}>
      <UnsavedEditsContext.Provider value={unsaved}>
        <div className="bp" aria-label={`${meta.displayName}: ${t(BOT_SECTION_LABEL_KEYS[section])}`}>
          <BotHeader meta={meta} />
          <div className="bp-body">
            <SectionNav section={section} onSelect={select} counts={counts} dots={dots} />
            <div className="bp-content">{content()}</div>
          </div>
        </div>
      </UnsavedEditsContext.Provider>
    </ManagedProfileContext.Provider>
  )
}
