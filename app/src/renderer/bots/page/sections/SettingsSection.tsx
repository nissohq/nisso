import { useState, type ReactNode } from 'react'
import { adminErrorDetail, adminErrorText } from '../../../../shared/admin'
import type { BotSection } from '../../../../shared/bots'
import { MemorySourceTab } from '../../../manage/MemorySourceTab'
import { McpTab } from '../../../manage/McpTab'
import { ModelSection } from '../../../manage/ModelSection'
import { SkillsTab } from '../../../manage/SkillsTab'
import { isMobile } from '../../../mobile/platform'
import { Btn } from '../../../settings/ui'
import { AllowlistSection } from '../../settings/AllowlistSection'
import { ChannelsTab } from '../../settings/ChannelsTab'
import { CronTab } from '../../settings/CronTab'
import { KeysTab } from '../../settings/KeysTab'
import { ProfileTab } from '../../settings/ProfileTab'
import { ToolsetsTab } from '../../settings/ToolsetsTab'
import { SectionFrame } from '../SectionFrame'
import { BotToolsPlaceSlot } from '../slots'
import type { BotMeta } from '../useBotMeta'
import { BOT_SECTION_LABEL_KEYS } from '../../../../shared/bots'
import { useT } from '../../../i18n/I18nProvider'

const phone = isMobile()

function GatewayBanner({ meta, onChanged }: { meta: BotMeta; onChanged: () => void }) {
  const { t } = useT()
  const [msg, setMsg] = useState<{ text: string; detail?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  if (meta.life?.gatewayRunning !== false) return null
  const start = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await window.nisso.botGatewayStart(meta.name)
      setMsg({ text: r.already ? t('bots.gateway.already') : t('bots.gateway.started') })
      onChanged()
    } catch (e) {
      setMsg({ text: adminErrorText(e) || t('bots.gateway.startFailed'), detail: adminErrorDetail(e) || undefined })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bp-banner bp-banner-muted">
      <span>
        {t('bots.gateway.down', { name: meta.displayName })}
        {msg && (
          <>
            {' '}
            <span title={msg.detail}>{msg.text}</span>
          </>
        )}
      </span>
      {!phone && (
        <Btn disabled={busy} onClick={() => void start()}>
          {t('bots.gateway.start')}
        </Btn>
      )}
    </div>
  )
}

/** The settings-type sections of the bot page: a title and intro over the existing editors. */
export function SettingsSection({ section, meta, onReloadLife }: { section: BotSection; meta: BotMeta; onReloadLife: () => void }) {
  const { t } = useT()
  const N = meta.displayName
  const title = t(BOT_SECTION_LABEL_KEYS[section === 'overview' || section === 'conversations' || section === 'runs' || section === 'usage' ? 'memory' : section])
  let intro: ReactNode = ''
  let banner: ReactNode = null
  let body: ReactNode = null
  switch (section) {
    case 'personality':
      intro = t('bots.settings.intro.personality')
      body = <ProfileTab cards />
      break
    case 'model':
      intro = t('bots.settings.intro.model', { name: N })
      body = <ModelSection cards />
      break
    case 'tools':
      intro = t('bots.settings.intro.tools', { name: N })
      body = (
        <>
          <ToolsetsTab cards />
          <AllowlistSection cards />
          <BotToolsPlaceSlot profile={meta.name} />
        </>
      )
      break
    case 'skills':
      intro = t('bots.settings.intro.skills', { name: N })
      body = <SkillsTab cards />
      break
    case 'mcp':
      intro = t('bots.settings.intro.mcp', { name: N })
      body = <McpTab cards />
      break
    case 'messaging':
      intro = t('bots.settings.intro.messaging', { name: N })
      banner = <GatewayBanner meta={meta} onChanged={onReloadLife} />
      body = <ChannelsTab cards />
      break
    case 'cron':
      intro = t('bots.settings.intro.cron', { name: N })
      body = <CronTab />
      break
    case 'keys':
      intro = t('bots.settings.intro.keys', { name: N })
      body = <KeysTab cards />
      break
    default:
      intro = t('bots.settings.intro.memory', { name: N })
      body = <MemorySourceTab cards />
  }
  return (
    <SectionFrame title={title} intro={intro} banner={banner}>
      {body}
    </SectionFrame>
  )
}
