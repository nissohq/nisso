import { Files } from '../pages/Files'
import { Tasks } from '../pages/Tasks'
import { useEngine } from '../hooks/useEngine'
import { useInboxState } from '../hooks/useInbox'
import { useT } from '../i18n/I18nProvider'
import { BackBar } from './BackBar'
import { BotsScreen } from './BotsScreen'
import { ChatScreen } from './ChatScreen'
import { CronScreen } from './CronScreen'
import { HomeScreen } from './HomeScreen'
import { InboxScreen } from './InboxScreen'
import { ProjectsScreen } from './projects/ProjectsScreen'
import { SettingsScreen } from './SettingsScreen'
import type { MobileScreens } from './MobileApp'
import { DocScreen } from './docs/DocScreen'
import { backTo, docOf, docRoute, goBack, pushRoute, replaceRoute, type MobileRoute } from './routes'

function InboxRoute({ route }: { route: Extract<MobileRoute, { tab: 'inbox' }> }) {
  const { items, loaded } = useInboxState()
  return <InboxScreen items={items} loaded={loaded} route={route} onRoute={pushRoute} onBack={() => goBack({ tab: 'inbox' })} />
}

type MoreRouteT = Extract<MobileRoute, { tab: 'more' }>

function MoreSectionBody({ route }: { route: MoreRouteT }) {
  const { t } = useT()
  const { conn } = useEngine()
  const bar = (labelKey: string) => <BackBar label={t('mobile.back')} title={t(labelKey)} onBack={() => goBack({ tab: 'more' })} />
  if (route.section === 'projects') return <ProjectsScreen path={route.path} />
  if (route.section === 'kanban')
    return (
      <>
        {bar('shell.routes.tasks')}
        <Tasks compact server={conn?.server} />
      </>
    )
  if (route.section === 'cron') return <CronScreen path={route.path} />
  if (route.section === 'files') {
    const doc = docOf(route)
    if (doc)
      return (
        <DocScreen
          key={doc}
          path={doc}
          onBack={() => backTo({ tab: 'more', section: 'files' })}
          onOpenDoc={(p) => pushRoute(docRoute(p))}
          onRenamed={(p) => replaceRoute(docRoute(p))}
        />
      )
    return (
      <>
        {bar('shell.routes.files')}
        <Files onOpenDoc={(p) => pushRoute(docRoute(p))} />
      </>
    )
  }
  return <SettingsScreen path={route.path} />
}

/** The real screens, used by the phone entry (tests of the shell pass their own). */
export const mobileScreens: MobileScreens = {
  home: (link) => <HomeScreen link={link} />,
  inbox: (route) => <InboxRoute route={route} />,
  bots: (route, resumeKey) => <BotsScreen route={route} resumeKey={resumeKey} />,
  chat: (route, resumeKey) => <ChatScreen route={route} resumeKey={resumeKey} />,
  more: (route) => <MoreSectionBody route={route} />
}
