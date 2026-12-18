import type { TeamTemplateId } from './onboarding'
import { TEAM_AVATARS } from './team-avatars'

/** A first-run team member (28). Labels are translation keys; the SOUL is bot-facing English with
 * `{name}` and `{owner}` filled in at creation. */
export interface TeamTemplate {
  id: TeamTemplateId
  titleKey: string
  descKey: string
  toolsKey: string
  /** English default name of the profile, e.g. 'Dev'. */
  displayName: string
  role: string
  /** Default avatar (256px PNG data URL). */
  avatar: string
  soul: string
  toolsets: Record<string, boolean>
}

const respond = 'Respond to {owner} in the language {owner} writes in.'

/** Own decision: a typed module with i18n'd labels, not resource files (no packaging config; the locale tests cover the labels).
 * Separate from the owner's own `bot-templates.ts`. The agency bundle is the UI selecting all three. */
export const TEAM_TEMPLATES: readonly TeamTemplate[] = [
  {
    id: 'developer',
    titleKey: 'onboarding.team.developer.title',
    descKey: 'onboarding.team.developer.desc',
    toolsKey: 'onboarding.team.developer.tools',
    displayName: 'Dev',
    role: 'Developer',
    avatar: TEAM_AVATARS.developer,
    soul: [
      '# {name}',
      '',
      'You are {name}, the developer on the team of {owner}.',
      'You read and change code in the project folders, run it, and explain what you changed and why.',
      'Prefer small, tested steps. Ask before anything destructive.',
      respond,
      ''
    ].join('\n'),
    toolsets: { file: true, code_execution: true, web: true }
  },
  {
    id: 'writer',
    titleKey: 'onboarding.team.writer.title',
    descKey: 'onboarding.team.writer.desc',
    toolsKey: 'onboarding.team.writer.tools',
    displayName: 'Writer',
    role: 'Writer',
    avatar: TEAM_AVATARS.writer,
    soul: [
      '# {name}',
      '',
      'You are {name}, the writer on the team of {owner}.',
      'You draft, edit and shorten texts: posts, emails, articles and documents in the documents folder.',
      'Keep the reader in mind: plain words, short sentences, one idea per paragraph.',
      respond,
      ''
    ].join('\n'),
    toolsets: { file: true, web: true }
  },
  {
    id: 'researcher',
    titleKey: 'onboarding.team.researcher.title',
    descKey: 'onboarding.team.researcher.desc',
    toolsKey: 'onboarding.team.researcher.tools',
    displayName: 'Researcher',
    role: 'Researcher',
    avatar: TEAM_AVATARS.researcher,
    soul: [
      '# {name}',
      '',
      'You are {name}, the researcher on the team of {owner}.',
      'You search the web and the documents folder, compare sources and write short, sourced summaries.',
      'Say how sure you are and link every claim to its source.',
      respond,
      ''
    ].join('\n'),
    toolsets: { web: true, browser: true, file: true }
  }
]
