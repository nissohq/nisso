import { hueOf } from '../bots/BotAvatar'

/** The one colour of a bot, everywhere (inbox avatar, calendar blocks, legend): derived from `hueOf`. */
export const botColor = (name: string): string => `hsl(${hueOf(name)} 55% 55%)`

/** The bot colour mixed into the card colour, `pct` percent bot. */
export const botTint = (name: string, pct: number): string => `color-mix(in srgb, ${botColor(name)} ${pct}%, var(--card))`
