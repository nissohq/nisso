import { Brain, CalendarClock, Cpu, KeyRound, MessageSquare, Plug, Sparkles, UserRound, Wrench, type LucideIcon } from 'lucide-react'
import { useMemo } from 'react'
import { BOT_SECTION_LABEL_KEYS, type BotSection } from '../../shared/bots'
import { SettingsSection } from '../bots/page/sections/SettingsSection'
import { useBotMeta, useLifecycleMap } from '../bots/page/useBotMeta'
import { useT } from '../i18n/I18nProvider'
import { ManagedProfileContext } from '../manage/ManagedProfile'
import { UnsavedEditsContext, useUnsavedEditsState } from '../manage/UnsavedEdits'
import '../bots/page/bot-page.css'
import '../settings/settings.css'
import { BackBar } from './BackBar'
import { MenuRow } from './SettingsScreen'

const SECTIONS: { id: BotSection; Icon: LucideIcon }[] = [
  { id: 'personality', Icon: UserRound },
  { id: 'model', Icon: Cpu },
  { id: 'cron', Icon: CalendarClock },
  { id: 'memory', Icon: Brain },
  { id: 'skills', Icon: Sparkles },
  { id: 'tools', Icon: Wrench },
  { id: 'mcp', Icon: Plug },
  { id: 'messaging', Icon: MessageSquare },
  { id: 'keys', Icon: KeyRound }
]

export const botSettingsSection = (v?: string): BotSection | undefined => SECTIONS.find((s) => s.id === v)?.id

/** A bot's settings as a list, on its own page. */
export function BotSettingsMenu({ onPick }: { onPick: (id: BotSection) => void }) {
  const { t } = useT()
  return (
    <div className="m-more">
      {SECTIONS.map(({ id, Icon }) => (
        <MenuRow key={id} label={t(BOT_SECTION_LABEL_KEYS[id])} Icon={Icon} onClick={() => onPick(id)} />
      ))}
    </div>
  )
}

/** One of them, full screen, with the cards of the Mac's bot page. */
export function BotSettingsScreen({ bot, section, onBack }: { bot: string; section: BotSection; onBack: () => void }) {
  const { t } = useT()
  const { map, reload } = useLifecycleMap()
  const meta = useBotMeta(bot, map)
  const ctx = useMemo(() => ({ profile: bot, setProfile: () => {} }), [bot])
  const unsaved = useUnsavedEditsState()
  return (
    <ManagedProfileContext.Provider value={ctx}>
      <UnsavedEditsContext.Provider value={unsaved}>
        <BackBar label={meta.displayName} title={t(BOT_SECTION_LABEL_KEYS[section])} onBack={onBack} />
        <div className="st bp m-st">
          <SettingsSection section={section} meta={meta} onReloadLife={reload} />
        </div>
      </UnsavedEditsContext.Provider>
    </ManagedProfileContext.Provider>
  )
}
