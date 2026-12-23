import { translateLive } from '../../shared/i18n/errors'

/** The Settings section menu: three groups, the order and copy of the approved design (Settings.dc.html). */
export type SectionId = 'general' | 'model' | 'phone' | 'look' | 'engine' | 'homebase' | 'sharing' | 'updates' | 'skills' | 'mcp' | 'memory' | 'vault' | 'bots' | 'perms' | 'usage'

export interface SectionDef {
  id: SectionId
  /** Translation keys of the menu label and of the header copy under the title. */
  labelKey: string
  introKey: string
  /** The same copy in the live language, for code outside React. */
  readonly label: string
  readonly intro: string
  /** What the page applies to; 'profile' pages get the profile picker in the scope line. */
  scope: 'profile' | 'mac' | 'all-profiles' | 'all-bots'
}

export interface SectionGroup {
  id: string
  labelKey: string
  /** Empty for the bots group (its sub line is the bot count). */
  subKey: string
  badgeKey: string
  readonly label: string
  readonly sub: string
  readonly badge: string
  /** Bot-blue badge (the first group); the others are neutral. */
  accent?: boolean
  items: SectionDef[]
}

const section = (id: SectionId, labelKey: string, introKey: string, scope: SectionDef['scope']): SectionDef => ({
  id,
  labelKey,
  introKey,
  scope,
  get label() {
    return translateLive(labelKey)
  },
  get intro() {
    return translateLive(introKey)
  }
})

const group = (id: string, labelKey: string, subKey: string, badgeKey: string, items: SectionDef[], accent?: boolean): SectionGroup => ({
  id,
  labelKey,
  subKey,
  badgeKey,
  accent,
  items,
  get label() {
    return translateLive(labelKey)
  },
  get sub() {
    return subKey ? translateLive(subKey) : ''
  },
  get badge() {
    return translateLive(badgeKey)
  }
})

export const GROUPS: SectionGroup[] = [
  group(
    'app',
    'settings.sections.groups.app.label',
    'settings.sections.groups.app.sub',
    'settings.sections.groups.app.badge',
    [
      section('general', 'settings.sections.general.label', 'settings.sections.general.intro', 'profile'),
      section('model', 'settings.sections.model.label', 'settings.sections.model.intro', 'profile'),
      section('phone', 'settings.sections.phone.label', 'settings.sections.phone.intro', 'mac'),
      section('look', 'settings.sections.look.label', 'settings.sections.look.intro', 'mac'),
      section('engine', 'engine.section.label', 'engine.section.intro', 'mac'),
      section('homebase', 'homebase.section.label', 'homebase.section.intro', 'mac'),
      section('sharing', 'sharing.section.label', 'sharing.section.intro', 'mac'),
      section('updates', 'updates.settings.label', 'updates.settings.intro', 'mac')
    ],
    true
  ),
  group('knowledge', 'settings.sections.groups.knowledge.label', 'settings.sections.groups.knowledge.sub', 'settings.sections.groups.knowledge.badge', [
    section('skills', 'settings.sections.skills.label', 'settings.sections.skills.intro', 'profile'),
    section('mcp', 'settings.sections.mcp.label', 'settings.sections.mcp.intro', 'profile'),
    section('memory', 'settings.sections.memory.label', 'settings.sections.memory.intro', 'profile'),
    section('vault', 'settings.sections.vault.label', 'settings.sections.vault.intro', 'all-profiles')
  ]),
  group('bots', 'settings.sections.groups.bots.label', '', 'settings.sections.groups.bots.badge', [
    section('bots', 'settings.sections.bots.label', 'settings.sections.bots.intro', 'all-bots'),
    section('perms', 'settings.sections.perms.label', 'settings.sections.perms.intro', 'all-bots'),
    section('usage', 'settings.sections.usage.label', 'settings.sections.usage.intro', 'all-bots')
  ])
]

export const SECTIONS: SectionDef[] = GROUPS.flatMap((g) => g.items)
/** On the VPS's page these are the app's around it: the Mac's phone, engine, sharing and updates. */
export const MAC_SECTIONS: ReadonlySet<SectionId> = new Set(['phone', 'engine', 'sharing', 'updates'])
export const DEFAULT_SECTION: SectionId = 'general'
export const isSectionId = (v: unknown): v is SectionId => SECTIONS.some((s) => s.id === v)
export const sectionDef = (id: SectionId): SectionDef => SECTIONS.find((s) => s.id === id) ?? SECTIONS[0]
