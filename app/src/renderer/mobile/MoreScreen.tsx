import { CalendarClock, ChevronRight, FileText, ListChecks, Settings } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { useT } from '../i18n/I18nProvider'
import { SubscriptionUsage } from '../shell/SubscriptionUsage'
import { BackBar } from './BackBar'
import { goBack, pushRoute, type MobileRoute, type MoreSection } from './routes'

type MoreRoute = Extract<MobileRoute, { tab: 'more' }>
interface Row {
  section: MoreSection
  labelKey: string
  Icon: ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: boolean }>
}

const TOOLS: Row[] = [
  { section: 'cron', labelKey: 'shell.routes.cron', Icon: CalendarClock },
  { section: 'kanban', labelKey: 'shell.routes.tasks', Icon: ListChecks },
  { section: 'files', labelKey: 'shell.routes.files', Icon: FileText }
]
const SETTINGS: Row[] = [{ section: 'settings', labelKey: 'shell.routes.settings', Icon: Settings }]

/** The Tools tab: the sidebar's tools, the settings and the subscription's usage; a section fills the screen. */
export function MoreScreen({ route, renderSection }: { route: MoreRoute; renderSection?: (route: MoreRoute) => ReactNode }) {
  const { t } = useT()
  if (route.section) {
    // A section's screen brings its own header: some of them have screens of their own below.
    const own = renderSection?.(route)
    const labelKey = [...TOOLS, ...SETTINGS].find((r) => r.section === route.section)?.labelKey
    return (
      <>
        {own ?? (
          <>
            <BackBar label={t('mobile.back')} title={labelKey ? t(labelKey) : ''} onBack={() => goBack({ tab: 'more' })} />
            <p className="m-muted">{t('mobile.placeholder')}</p>
          </>
        )}
      </>
    )
  }
  const rows = (list: Row[]) => (
    <div className="m-more">
      {list.map(({ section, labelKey, Icon }) => (
        <button key={section} type="button" className="m-more-row" onClick={() => pushRoute({ tab: 'more', section })}>
          <Icon size={20} strokeWidth={1.75} aria-hidden={true} />
          <span className="m-more-label">{t(labelKey)}</span>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      ))}
    </div>
  )
  return (
    <>
      <h1 className="m-title">{t('mobile.tabs.tools')}</h1>
      {rows(TOOLS)}
      {rows(SETTINGS)}
      <SubscriptionUsage />
    </>
  )
}
