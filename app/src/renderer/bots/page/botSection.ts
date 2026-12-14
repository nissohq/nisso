import { BOT_SECTIONS, type BotSection } from '../../../shared/bots'
import { readJson, writeJson } from '../../sessions/lastSession'

export const SECTION_KEY = 'nisso.botSection'
const OLD_TAB_KEY = 'nisso.botTab'

const OLD_TO_SECTION: Record<string, BotSection> = {
  chat: 'conversations',
  runs: 'runs',
  usage: 'usage',
  settings: 'personality'
}

const isSection = (v: unknown): v is BotSection => typeof v === 'string' && (BOT_SECTIONS as readonly string[]).includes(v)

/** One-off: the old per-bot tab memory (`nisso.botTab`) becomes the section memory, then the old key goes away. */
export function migrateBotTabs(): void {
  try {
    const raw = localStorage.getItem(OLD_TAB_KEY)
    if (raw === null) return
    const old = readJson<Record<string, string>>(OLD_TAB_KEY, {})
    const cur = readJson<Record<string, BotSection>>(SECTION_KEY, {})
    const next = { ...cur }
    for (const [bot, tab] of Object.entries(old)) {
      const s = OLD_TO_SECTION[tab]
      if (s && next[bot] === undefined) next[bot] = s
    }
    writeJson(SECTION_KEY, next)
    localStorage.removeItem(OLD_TAB_KEY)
  } catch {
    /* storage unavailable */
  }
}

export function loadSections(): Record<string, BotSection> {
  migrateBotTabs()
  const v = readJson<Record<string, unknown>>(SECTION_KEY, {})
  const out: Record<string, BotSection> = {}
  for (const [k, s] of Object.entries(v && typeof v === 'object' ? v : {})) if (isSection(s)) out[k] = s
  return out
}

export function rememberSection(bot: string, section: BotSection): void {
  writeJson(SECTION_KEY, { ...loadSections(), [bot]: section })
}

/** The section to show: the one asked for, else the bot's last one, else the overview. */
export function sectionFor(bot: string, asked: BotSection | undefined): BotSection {
  return asked ?? loadSections()[bot] ?? 'overview'
}
