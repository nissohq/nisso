import type { Tone } from '../../shared/onboarding'

/** Bot-facing copy: English in code (the 26 rule). It names no reply language: the app starts in English and
 * the owner picks theirs later in Settings, which would not reach a language written here. */
const TONE_LINE: Record<Tone, string> = {
  concise: 'Short and to the point. Lead with the answer.',
  friendly: 'Warm and friendly, but still efficient.',
  detailed: 'Thorough: explain your reasoning and list the steps.'
}

/** One line of user text: no newlines (so it cannot add Markdown headings), trimmed. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

/** The main assistant's SOUL.md from the wizard's choices. */
export function buildSoul(o: { name: string; tone: Tone; business: string; owner: string }): string {
  const name = oneLine(o.name)
  const owner = oneLine(o.owner)
  const business = oneLine(o.business).replace(/\.+$/, '')
  const lines = [`# ${name}`, '', `You are ${name}, the main assistant of ${owner}.`]
  if (business) lines.push(`${owner}'s work: ${business}.`)
  lines.push(`Style: ${TONE_LINE[o.tone]}`, `Respond to ${owner} in the language ${owner} writes in.`, '')
  return lines.join('\n')
}
