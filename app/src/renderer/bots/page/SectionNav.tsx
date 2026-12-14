import { BookKey, Brain, CircleDollarSign, Clock, Diamond, MessageSquareQuote, Pencil, Plug, RotateCw, Send, Sparkles, SquareTerminal, Target, type LucideIcon } from 'lucide-react'
import { BOT_SECTIONS, BOT_SECTION_LABEL_KEYS, SETTINGS_SECTIONS, type BotSection } from '../../../shared/bots'
import { useT } from '../../i18n/I18nProvider'

const ICONS: Record<BotSection, LucideIcon> = {
  overview: Target,
  conversations: MessageSquareQuote,
  runs: RotateCw,
  usage: CircleDollarSign,
  personality: Pencil,
  model: Diamond,
  tools: SquareTerminal,
  skills: Sparkles,
  mcp: Plug,
  messaging: Send,
  cron: Clock,
  keys: BookKey,
  memory: Brain
}

export type NavDot = 'warn' | 'accent' | 'dim'

interface Props {
  section: BotSection
  onSelect: (s: BotSection) => void
  counts: Partial<Record<BotSection, number>>
  dots: Partial<Record<BotSection, NavDot>>
}

/** Left section list of the bot page: four views, then the "Settings" group. */
/** The session lists come in pages of 50: a full page means "50 or more". */
const PAGE = 50

export function SectionNav({ section, onSelect, counts, dots }: Props) {
  const { t } = useT()
  return (
    <nav className="bp-nav" aria-label={t('bots.page.sections')}>
      {BOT_SECTIONS.map((s) => {
        const Icon = ICONS[s]
        const n = counts[s]
        const dot = dots[s]
        return (
          <div key={s} className="bp-nav-slot">
            {s === SETTINGS_SECTIONS[0] && <div className="bp-nav-head">{t('bots.page.settingsHead')}</div>}
            <button type="button" className="bp-nav-item" aria-current={s === section ? 'page' : undefined} onClick={() => onSelect(s)}>
              <span className="bp-nav-ico">
                <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
              </span>
              <span>{t(BOT_SECTION_LABEL_KEYS[s])}</span>
              <span className="bp-nav-fill" />
              {n !== undefined && n > 0 && <span className="bp-nav-n">{s !== 'cron' && n >= PAGE ? `${PAGE}+` : n}</span>}
              {dot && <span className={`bp-nav-dot bp-nav-dot-${dot}`} aria-hidden="true" />}
            </button>
          </div>
        )
      })}
    </nav>
  )
}
