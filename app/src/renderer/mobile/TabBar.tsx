import { Bot, House, Inbox, LayoutGrid, Plus } from 'lucide-react'
import type { ComponentType } from 'react'
import { useT } from '../i18n/I18nProvider'
import type { MobileTab } from './routes'

interface Tab {
  tab: MobileTab
  labelKey: string
  Icon: ComponentType<{ size?: number; strokeWidth?: number }>
}
const LEFT: Tab[] = [
  { tab: 'home', labelKey: 'shell.routes.home', Icon: House },
  { tab: 'inbox', labelKey: 'shell.routes.inbox', Icon: Inbox }
]
const RIGHT: Tab[] = [
  { tab: 'bots', labelKey: 'mobile.tabs.team', Icon: Bot },
  { tab: 'more', labelKey: 'mobile.tabs.tools', Icon: LayoutGrid }
]

/** The bottom bar: the desktop sidebar's groups, with a new conversation in the middle. */
export function TabBar({ active, badge, onSelect, onNew }: { active: MobileTab; badge: number; onSelect: (t: MobileTab) => void; onNew: () => void }) {
  const { t } = useT()
  const button = ({ tab, labelKey, Icon }: Tab) => (
    <button key={tab} type="button" className="m-tab" aria-current={active === tab ? 'page' : undefined} onClick={() => onSelect(tab)}>
      <span className="m-tab-icon">
        <Icon size={22} strokeWidth={1.75} />
        {tab === 'inbox' && badge > 0 && (
          <span className="m-badge" aria-label={t('mobile.tabs.pending', { count: badge })}>
            {badge}
          </span>
        )}
      </span>
      <span className="m-tab-label">{t(labelKey)}</span>
    </button>
  )
  return (
    <nav className="m-tabbar" aria-label={t('mobile.tabs.nav')}>
      {LEFT.map(button)}
      <button type="button" className="m-tab-new" aria-label={t('shell.newChat')} onClick={onNew}>
        <span>
          <Plus size={22} strokeWidth={2} aria-hidden="true" />
        </span>
      </button>
      {RIGHT.map(button)}
    </nav>
  )
}
