import { SectionFrame } from '../SectionFrame'
import { BotUsagePanel } from './BotUsagePanel'
import { useT } from '../../../i18n/I18nProvider'

/** Usage: this bot's numbers; the all-bots table lives in Settings › Usage. */
export function UsageSection({ profile, displayName }: { profile: string; displayName: string }) {
  const { t } = useT()
  return (
    <SectionFrame
      title={t('bots.section.usage')}
      intro={t('bots.usageSection.intro', { name: displayName })}
    >
      <BotUsagePanel profile={profile} />
    </SectionFrame>
  )
}
