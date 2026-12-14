// The "New bot" wizard's state and its pure derivations (rail subtitles, summary, the CreateBotInput).
import { soulFor, templateById, WIZARD_TOOLSETS } from '../../../shared/bot-templates'
import { checkProfileName, NAME_ERROR_KEYS, NO_ALIAS_NAMES, type BotTemplate, type CreateBotInput, type NameCheck } from '../../../shared/bots'
import { buildCron, describePick, type SchedulePick } from '../../cron/cronExpr'
import { clockHM, weekdayName } from '../../cron/dateLabels'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import type { TFunction } from 'i18next'
import { APP_NAMES } from '../../../shared/coexist'

const liveT = tr as unknown as TFunction

export type StartKind = 'tpl' | 'blank' | 'clone'
export type ModelChoice = 'inherit' | 'suggested' | 'cheap' | 'other'
export type Every = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom'
export const EVERY: readonly Every[] = ['daily', 'weekdays', 'weekly', 'monthly', 'custom']
export const EVERY_LABEL_KEYS: Record<Every, string> = {
  daily: 'bots.wizard.every.daily',
  weekdays: 'bots.wizard.every.weekdays',
  weekly: 'bots.wizard.every.weekly',
  monthly: 'bots.wizard.every.monthly',
  custom: 'bots.wizard.every.custom'
}
export const STEP_TITLE_KEYS = [
  'bots.wizard.step.basics',
  'bots.wizard.step.personality',
  'bots.wizard.step.model',
  'bots.wizard.step.access',
  'bots.wizard.step.channel',
  'bots.wizard.step.routines',
  'bots.wizard.step.summary'
] as const
export const TOKEN_RE = /^\d+:[A-Za-z0-9_-]{30,}$/
export const APP_MCP = APP_NAMES.appMcp

/** BotCreate.dc.html swatches (#2f9e8f #2f7fd8 #7c5cd6 #c2577a #c98a2b #d0694f #3f9b74 #5b6bd6). */
export const SWATCHES: readonly string[] = [
  'hsl(173 54% 40%)', 'hsl(212 69% 52%)', 'hsl(256 60% 60%)', 'hsl(338 46% 55%)', 'hsl(37 65% 48%)', 'hsl(12 58% 56%)', 'hsl(154 42% 43%)', 'hsl(233 60% 60%)'
]
/** The template cards' icon colours; also the avatar colour a template starts with. */
export const TEMPLATE_COLOR: Record<BotTemplate['id'], string> = {
  ppc: SWATCHES[0], writer: SWATCHES[3], research: 'hsl(187 48% 44%)', fin: SWATCHES[6], empty: SWATCHES[7]
}

export interface ModelRef {
  provider: string
  model: string
}

export interface CreateDraft {
  start: StartKind
  templateId: BotTemplate['id']
  cloneFrom: string
  /** Avatar colour picked from the swatches; null = the bot's own colour (nothing is written). */
  color: string | null
  /** The user picked a swatch: a template change keeps it. */
  colorPicked: boolean
  /** A picked image (data URL), wins over the colour. */
  image: string | null
  name: string
  role: string
  blurb: string
  /** null = engine default personality. */
  soul: string | null
  soulEdited: boolean
  model: ModelChoice
  otherModel: ModelRef | null
  effort: 'low' | 'medium' | 'high'
  toolsets: Record<string, boolean>
  docWrite: boolean
  /** Skills kept on; null = every skill of the source stays as it is. */
  keepSkills: string[] | null
  allSkills: boolean
  mcp: Record<string, boolean>
  shareKeys: boolean
  telegramOn: boolean
  token: string
  allowedUsers: string
  homeChannel: string
  skipChannel: boolean
  routineName: string
  routinePrompt: string
  every: Every
  time: string
  weekday: number
  monthDay: number
  customCron: string
  /** 'auto' = Telegram too when a channel is set (the mockup's default), else the runs only. */
  deliver: 'auto' | 'local' | 'telegram'
  skipRoutine: boolean
}

const pickOf = (r: { schedule: string } | null): { every: Every; time: string; weekday: number; monthDay: number } => {
  const p = (r?.schedule ?? '0 8 * * 1').split(/\s+/)
  const time = `${String(Number(p[1]) || 0).padStart(2, '0')}:${String(Number(p[0]) || 0).padStart(2, '0')}`
  if (p[2] !== '*') return { every: 'monthly', time, weekday: 1, monthDay: Number(p[2]) || 1 }
  if (p[4] === '1-5') return { every: 'weekdays', time, weekday: 1, monthDay: 1 }
  if (p[4] !== '*') return { every: 'weekly', time, weekday: Number(p[4]) % 7, monthDay: 1 }
  return { every: 'daily', time, weekday: 1, monthDay: 1 }
}

/**
 * Template defaults; `name` and the user's other choices that do not depend on the template are kept from `prev`.
 * `owner` goes into the SOUL (empty while unknown: the `{owner}` placeholder stays, and main fills it at create).
 */
export function applyTemplate(prev: CreateDraft | null, start: StartKind, templateId: BotTemplate['id'], owner = ''): CreateDraft {
  const t = templateById(templateId)
  const name = prev?.name ?? ''
  const toolsets: Record<string, boolean> = {}
  for (const ts of WIZARD_TOOLSETS) toolsets[ts.name] = t.id === 'empty' ? ts.name !== 'browser' && ts.name !== 'code_execution' : t.toolsets.includes(ts.name)
  const r = t.routine
  return {
    start,
    templateId: t.id,
    cloneFrom: prev?.cloneFrom ?? '',
    color: prev?.colorPicked ? prev.color : TEMPLATE_COLOR[t.id],
    colorPicked: prev?.colorPicked ?? false,
    image: prev?.image ?? null,
    name,
    role: t.roleKey ? tr(t.roleKey) : '',
    blurb: templateBlurb(t, owner),
    soul: t.soul === null ? null : soulFor(t, name, owner),
    soulEdited: false,
    model: 'inherit',
    otherModel: null,
    effort: prev?.effort ?? 'medium',
    toolsets,
    docWrite: true,
    keepSkills: t.keepSkills.length ? [...t.keepSkills] : null,
    allSkills: t.keepSkills.length === 0,
    mcp: Object.fromEntries(t.mcpServers.map((m) => [m, true])),
    shareKeys: prev?.shareKeys ?? true,
    telegramOn: prev?.telegramOn ?? true,
    token: prev?.token ?? '',
    allowedUsers: prev?.allowedUsers ?? '',
    homeChannel: prev?.homeChannel ?? '',
    skipChannel: prev?.skipChannel ?? false,
    routineName: r ? tr(r.nameKey) : '',
    routinePrompt: r ? tr(r.promptKey) : '',
    ...pickOf(r),
    customCron: r?.schedule ?? '0 8 * * 1',
    deliver: 'auto',
    skipRoutine: r === null
  }
}

export const initialDraft = (): CreateDraft => applyTemplate(null, 'tpl', 'ppc')

export function nameCheck(d: CreateDraft, existing: readonly string[]): NameCheck {
  return checkProfileName(d.name, existing)
}

/** The inline error under Name; empty names are only "Name needed" on the rail, not an error. */
export function nameError(c: NameCheck, typed: string): string {
  if (c.ok || c.reason === 'empty') return ''
  return tr(NAME_ERROR_KEYS[c.reason], { name: typed.trim() })
}

/** "Id: piper" */
export function idLine(id: string): string {
  if (!id) return tr('bots.wizard.idFromName')
  return tr('bots.wizard.idLine', { id })
}

export function schedulePick(d: CreateDraft): SchedulePick {
  switch (d.every) {
    case 'daily':
      return { kind: 'daily', time: d.time }
    case 'weekdays':
      return { kind: 'weekly', days: [1, 2, 3, 4, 5], time: d.time }
    case 'weekly':
      return { kind: 'weekly', days: [d.weekday], time: d.time }
    case 'monthly':
      return { kind: 'monthly', day: d.monthDay, time: d.time }
    case 'custom':
      return { kind: 'custom', expr: d.customCron }
  }
}

/** Weekly cron for weekdays uses the 1-5 range. */
export function scheduleExpr(d: CreateDraft): string {
  if (d.every === 'weekdays') {
    const [h, m] = d.time.split(':').map(Number)
    return `${m || 0} ${h || 0} * * 1-5`
  }
  return buildCron(schedulePick(d))
}

const clock = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return clockHM(h || 0, m || 0, liveLang())
}

/** "Monday · 8:00" */
export function whenShort(d: CreateDraft): string {
  switch (d.every) {
    case 'daily':
      return tr('bots.wizard.when.daily', { time: clock(d.time) })
    case 'weekdays':
      return tr('bots.wizard.when.weekdays', { time: clock(d.time) })
    case 'weekly':
      return tr('bots.wizard.when.weekly', { day: weekdayName(d.weekday % 7, liveLang()), time: clock(d.time) })
    case 'monthly':
      return tr('bots.wizard.when.monthly', { day: d.monthDay, time: clock(d.time) })
    case 'custom':
      return describePick(schedulePick(d), liveT, liveLang())
  }
}

/** The routine's effective delivery. */
export const deliverOf = (d: CreateDraft): 'local' | 'telegram' => (channelOn(d) && d.deliver !== 'local' ? 'telegram' : 'local')

export const telegramOk = (d: CreateDraft): boolean => TOKEN_RE.test(d.token.trim())
export const channelOn = (d: CreateDraft): boolean => !d.skipChannel && d.telegramOn && telegramOk(d)
export const routineOn = (d: CreateDraft): boolean => !d.skipRoutine && !!d.routineName.trim() && !!scheduleExpr(d)

export interface ModelRow {
  key: ModelChoice
  label: string
  desc: string
  meta: string
  suggested: boolean
  ref: ModelRef | null
}

const family = (m: string): 'opus' | 'sonnet' | 'haiku' | null => (/opus/i.test(m) ? 'opus' : /sonnet/i.test(m) ? 'sonnet' : /haiku/i.test(m) ? 'haiku' : null)
/** Rough weekly cost at a template's pace (one report a week, a few questions a day). */
const ESTIMATE = { opus: 14, sonnet: 4, haiku: 1 }
export const estimate = (m: string): string => {
  const f = family(m)
  return f ? tr('bots.wizard.perWeek', { usd: ESTIMATE[f] }) : ''
}

/** The Model step's rows: like the main bot, the template's suggestion (if different), a cheap one, other. */
export function modelRows(def: ModelRef | null, suggestion: ModelRef | null, models: readonly ModelRef[], providerName: (slug: string) => string): ModelRow[] {
  const sameFamily = (want: string) => models.find((m) => family(m.model) === family(want) && !/-max$/.test(m.model)) ?? null
  const rows: ModelRow[] = [
    { key: 'inherit', label: tr('bots.wizard.model.inherit'), desc: def ? `${def.model} · ${providerName(def.provider)}` : tr('bots.wizard.model.assistantModel'), meta: def ? estimate(def.model) : '', suggested: false, ref: null }
  ]
  const sug = suggestion ? (models.some((m) => m.model === suggestion.model) ? suggestion : sameFamily(suggestion.model) ?? suggestion) : null
  if (sug && sug.model !== def?.model) rows.push({ key: 'suggested', label: sug.model, desc: tr('bots.wizard.model.suggested', { provider: providerName(sug.provider) }), meta: estimate(sug.model), suggested: true, ref: sug })
  const cheap = models.find((m) => family(m.model) === 'haiku')
  if (cheap && cheap.model !== def?.model && cheap.model !== sug?.model)
    rows.push({ key: 'cheap', label: cheap.model, desc: tr('bots.wizard.model.cheap', { provider: providerName(cheap.provider) }), meta: estimate(cheap.model), suggested: false, ref: cheap })
  rows.push({ key: 'other', label: tr('bots.wizard.model.other'), desc: tr('bots.wizard.model.otherDesc'), meta: '', suggested: false, ref: null })
  return rows
}

export function chosenModel(d: CreateDraft, rows: readonly ModelRow[]): ModelRef | null {
  if (d.model === 'other') return d.otherModel
  return rows.find((r) => r.key === d.model)?.ref ?? null
}

export const EFFORT_LABEL_KEYS: Record<CreateDraft['effort'], string> = { low: 'bots.wizard.effort.low', medium: 'bots.wizard.effort.medium', high: 'bots.wizard.effort.high' }

export function sourceLabel(d: CreateDraft, displayOf: (n: string) => string = (n) => n): string {
  if (d.start === 'clone') return d.cloneFrom ? tr('bots.wizard.source.copyOf', { name: displayOf(d.cloneFrom) }) : tr('bots.wizard.source.copy')
  return d.templateId === 'empty' ? tr('bots.wizard.source.empty') : tr(templateById(d.templateId).titleKey)
}

export function toolsetCount(d: CreateDraft): number {
  return Object.values(d.toolsets).filter(Boolean).length + (d.docWrite ? 1 : 0)
}
export const skillCount = (d: CreateDraft, all: number): number => (d.allSkills || d.keepSkills === null ? all : d.keepSkills.length)
export const mcpOn = (d: CreateDraft): string[] => Object.entries(d.mcp).filter(([, on]) => on).map(([n]) => n)

/** The rail subtitle of each step (index 6, Summary, has none). */
export function railSubs(d: CreateDraft, ctx: { modelLabel: string; allSkills: number; displayOf?: (n: string) => string }): string[] {
  return [
    d.name.trim() ? `${d.name.trim()} · ${sourceLabel(d, ctx.displayOf)}` : tr('bots.wizard.rail.nameNeeded'),
    d.soul === null ? tr('bots.wizard.rail.assistantDefault') : d.soulEdited ? tr('bots.wizard.rail.soulEdited') : d.start === 'clone' ? tr('bots.wizard.rail.soulCopied') : tr('bots.wizard.rail.soulTemplate'),
    ctx.modelLabel,
    tr('bots.wizard.rail.access', { tools: toolsetCount(d), skills: skillCount(d, ctx.allSkills), mcp: mcpOn(d).length }),
    d.skipChannel || !d.telegramOn ? tr('bots.wizard.rail.skipped') : telegramOk(d) ? tr('bots.wizard.rail.tokenSet') : 'Telegram',
    d.skipRoutine ? tr('bots.wizard.rail.skipped') : d.routineName.trim() || tr('bots.wizard.rail.notSet'),
    ''
  ]
}

/** What the create call gets. `avatar` is rendered by the caller (a picked image, or a one-letter PNG of the colour). */
export function toInput(d: CreateDraft, id: string, model: ModelRef | null, avatar: string | null): CreateBotInput {
  const toolsets: Record<string, boolean> = { ...d.toolsets }
  const mcpEnabled: Record<string, boolean> = { ...d.mcp }
  const tg = channelOn(d)
  return {
    id,
    displayName: d.name.trim(),
    role: d.role.trim(),
    blurb: d.blurb.trim(),
    source: d.start === 'clone' && d.cloneFrom ? { kind: 'clone', from: d.cloneFrom } : d.templateId === 'empty' || d.start === 'blank' ? { kind: 'empty' } : { kind: 'template', templateId: d.templateId },
    avatar,
    soul: d.soul,
    model,
    reasoningEffort: d.effort,
    toolsets,
    keepSkills: d.allSkills ? null : d.keepSkills,
    mcpEnabled,
    appMcp: d.docWrite,
    telegram: tg ? { token: d.token.trim(), allowedUsers: d.allowedUsers.trim() } : null,
    routine: routineOn(d) ? { name: d.routineName.trim(), schedule: scheduleExpr(d), prompt: d.routinePrompt.trim(), label: whenShort(d) } : null,
    shareKeys: d.shareKeys,
    routineDeliver: deliverOf(d),
    ...(tg && d.homeChannel.trim() ? { telegramHomeChannel: d.homeChannel.trim() } : {})
  }
}

/** Source-dependent defaults once the source profile's data is in: MCP switches for every server it has, only skills
 * that exist, and for a copy the copied bot's toolsets and SOUL. Called on data load and on a template change. */
export function withSource(
  d: CreateDraft,
  src: { mcp: { name: string; enabled: boolean }[] | null; skills: { name: string }[] | null; toolsets: { name: string; enabled: boolean }[] | null; soul: string | null }
): CreateDraft {
  const t = templateById(d.templateId)
  const fromTemplate = d.start !== 'clone' && t.id !== 'empty'
  const next = { ...d }
  if (src.mcp) next.mcp = Object.fromEntries(src.mcp.map((s) => [s.name, fromTemplate ? t.mcpServers.includes(s.name) : s.enabled]))
  if (src.skills && fromTemplate && d.keepSkills) {
    const have = new Set(src.skills.map((s) => s.name))
    next.keepSkills = d.keepSkills.filter((n) => have.has(n))
    // None of the template's skills exist here: keep every skill rather than claim "0 skill".
    if (next.keepSkills.length === 0) {
      next.keepSkills = null
      next.allSkills = true
    }
  }
  if (d.start === 'clone') {
    next.keepSkills = null
    next.allSkills = true
    next.routineName = ''
    next.routinePrompt = ''
    next.skipRoutine = true
    if (src.toolsets) for (const ts of WIZARD_TOOLSETS) next.toolsets = { ...next.toolsets, [ts.name]: !!src.toolsets.find((x) => x.name === ts.name)?.enabled }
    if (!d.soulEdited) next.soul = src.soul
  }
  return next
}

/** The template's blurb (UI copy); the writer's names the owner ("in {owner}'s voice"), generic until the name is known. */
export const templateBlurb = (t: BotTemplate, owner: string): string =>
  !t.blurbKey ? '' : !owner.trim() && t.blurbNoOwnerKey ? tr(t.blurbNoOwnerKey) : tr(t.blurbKey, { owner: owner.trim() })

/** The owner's name arrived after the draft was built: an untouched template blurb and SOUL pick it up. */
export function withOwner(d: CreateDraft, owner: string): CreateDraft {
  if (!owner || d.start === 'clone') return d
  const t = templateById(d.templateId)
  const blurb = d.blurb === templateBlurb(t, '') ? templateBlurb(t, owner) : d.blurb
  return followName({ ...d, blurb }, { name: d.name }, owner)
}

/** An untouched template SOUL follows the typed name ("# Piper – PPC analyst"). */
export function followName(d: CreateDraft, patch: Partial<CreateDraft>, owner = ''): CreateDraft {
  if (!('name' in patch) || d.soulEdited || d.start === 'clone' || d.soul === null) return d
  const t = templateById(d.templateId)
  return t.soul === null ? d : { ...d, soul: soulFor(t, d.name.trim(), owner) }
}
