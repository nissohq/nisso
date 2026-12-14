// Round 24: the fixed bot templates of the "New bot" wizard (BotCreate.dc.html `TPL`). The engine has no template API;
// a template is a SOUL, a model suggestion, toolsets, kept skills, MCP servers and a first routine.
// The SOUL is bot-facing (English); role, blurb, routine name and prompt and the "Try it" questions are UI copy
// (locale keys under bots.template.<id>): the owner edits them in the wizard, and the routine prompt is then theirs.
import type { BotTemplate } from './bots'
import { translateLive } from './i18n/errors'
import type { RelativeT } from './i18n/format'
import { OWNER_OVERLAY } from './owner-overlay'

/** hermes-agent tools/toolsets.py CONFIGURABLE_TOOLSETS. */
export const KNOWN_TOOLSETS: readonly string[] = [
  'web', 'browser', 'terminal', 'file', 'code_execution', 'vision', 'video', 'image_gen', 'video_gen', 'x_search', 'tts', 'stt',
  'skills', 'todo', 'kanban', 'memory', 'context_engine', 'session_search', 'connections', 'clarify', 'delegation', 'cronjob',
  'discord', 'discord_admin', 'computer_use'
]

/** Translation keys of the names and one-line descriptions of the engine toolsets (CONFIGURABLE_TOOLSETS); engine sends English. */
export const TOOLSET_KEYS: Readonly<Record<string, { label: string; desc: string }>> = {
  web: { label: 'bots.toolset.web.label', desc: 'bots.toolset.web.desc' },
  browser: { label: 'bots.toolset.browser.label', desc: 'bots.toolset.browser.desc' },
  terminal: { label: 'bots.toolset.terminal.label', desc: 'bots.toolset.terminal.desc' },
  file: { label: 'bots.toolset.file.label', desc: 'bots.toolset.file.desc' },
  code_execution: { label: 'bots.toolset.code_execution.label', desc: 'bots.toolset.code_execution.desc' },
  vision: { label: 'bots.toolset.vision.label', desc: 'bots.toolset.vision.desc' },
  video: { label: 'bots.toolset.video.label', desc: 'bots.toolset.video.desc' },
  image_gen: { label: 'bots.toolset.image_gen.label', desc: 'bots.toolset.image_gen.desc' },
  video_gen: { label: 'bots.toolset.video_gen.label', desc: 'bots.toolset.video_gen.desc' },
  x_search: { label: 'bots.toolset.x_search.label', desc: 'bots.toolset.x_search.desc' },
  tts: { label: 'bots.toolset.tts.label', desc: 'bots.toolset.tts.desc' },
  stt: { label: 'bots.toolset.stt.label', desc: 'bots.toolset.stt.desc' },
  skills: { label: 'bots.toolset.skills.label', desc: 'bots.toolset.skills.desc' },
  todo: { label: 'bots.toolset.todo.label', desc: 'bots.toolset.todo.desc' },
  kanban: { label: 'bots.toolset.kanban.label', desc: 'bots.toolset.kanban.desc' },
  memory: { label: 'bots.toolset.memory.label', desc: 'bots.toolset.memory.desc' },
  context_engine: { label: 'bots.toolset.context_engine.label', desc: 'bots.toolset.context_engine.desc' },
  session_search: { label: 'bots.toolset.session_search.label', desc: 'bots.toolset.session_search.desc' },
  connections: { label: 'bots.toolset.connections.label', desc: 'bots.toolset.connections.desc' },
  clarify: { label: 'bots.toolset.clarify.label', desc: 'bots.toolset.clarify.desc' },
  delegation: { label: 'bots.toolset.delegation.label', desc: 'bots.toolset.delegation.desc' },
  cronjob: { label: 'bots.toolset.cronjob.label', desc: 'bots.toolset.cronjob.desc' },
  discord: { label: 'bots.toolset.discord.label', desc: 'bots.toolset.discord.desc' },
  discord_admin: { label: 'bots.toolset.discord_admin.label', desc: 'bots.toolset.discord_admin.desc' },
  computer_use: { label: 'bots.toolset.computer_use.label', desc: 'bots.toolset.computer_use.desc' }
}

/** The name of a toolset in the UI language; an unknown (plugin) one keeps its id, never the engine's English label. */
export const toolsetLabel = (name: string, t: RelativeT = translateLive): string => (Object.hasOwn(TOOLSET_KEYS, name) ? t(TOOLSET_KEYS[name].label) : name)

/** The one-line description of a known toolset; '' for an unknown one. */
export const toolsetDesc = (name: string, t: RelativeT = translateLive): string => (Object.hasOwn(TOOLSET_KEYS, name) ? t(TOOLSET_KEYS[name].desc) : '')

/** The toolsets the wizard's "Tools" list shows, in its order, with the mockup's labels. */
export const WIZARD_TOOLSETS: readonly { name: string; labelKey: string; icon: string; descKey: string | null }[] = [
  { name: 'web', labelKey: 'bots.toolset.web.label', icon: '⌕', descKey: null },
  { name: 'browser', labelKey: 'bots.toolset.browser.label', icon: '◫', descKey: 'bots.toolset.browser.desc' },
  { name: 'file', labelKey: 'bots.toolset.file.label', icon: '▤', descKey: 'bots.wizardTool.fileDesc' },
  { name: 'code_execution', labelKey: 'bots.toolset.code_execution.label', icon: '⌘', descKey: 'bots.wizardTool.codeDesc' },
  { name: 'terminal', labelKey: 'bots.toolset.terminal.label', icon: '›_', descKey: 'bots.wizardTool.terminalDesc' }
]

const SONNET = { provider: 'anthropic', model: 'claude-sonnet-5-5' }
const OPUS = { provider: 'anthropic', model: 'claude-opus-5-5' }

/** The templates as shipped; an install's private overlay (owner-overlay.ts) may replace their skills and MCP servers. */
const BASE_TEMPLATES: readonly BotTemplate[] = [
  {
    id: 'ppc',
    titleKey: 'bots.template.ppc.title',
    icon: '◢',
    descriptionKey: 'bots.template.ppc.description',
    roleKey: 'bots.template.ppc.role',
    blurbKey: 'bots.template.ppc.blurb',
    tryAskingKeys: ['bots.template.ppc.try1', 'bots.template.ppc.try2', 'bots.template.ppc.try3'],
    soul: `# {name} – PPC analyst

You are {name}, {owner}'s ad analyst. You watch {owner}'s
Google Ads and Meta campaigns.

## How you work
- You start with the numbers: spend, conversions, CPA, ROAS, compared with the previous week.
- You note the source of every claim (account, campaign, period).
- You make suggestions, but you do NOT change campaigns, budgets or bids.
- Short and informal (in Hungarian, use the informal "te" form). A table when there are 3+ numbers.

## Never
- You do not turn on or launch ads.
- You do not send email to a client without {owner}'s approval.`,
    model: SONNET,
    toolsets: ['web', 'browser', 'file', 'code_execution'],
    keepSkills: ['dataviz', 'xlsx', 'last30days'],
    mcpServers: ['clarity', 'gmail'],
    routine: {
      nameKey: 'bots.template.ppc.routineName',
      schedule: '0 8 * * 1',
      promptKey: 'bots.template.ppc.routinePrompt'
    }
  },
  {
    id: 'writer',
    titleKey: 'bots.template.writer.title',
    icon: '✎',
    descriptionKey: 'bots.template.writer.description',
    roleKey: 'bots.template.writer.role',
    blurbKey: 'bots.template.writer.blurb',
    blurbNoOwnerKey: 'bots.template.writer.blurbNoOwner',
    tryAskingKeys: ['bots.template.writer.try1', 'bots.template.writer.try2', 'bots.template.writer.try3'],
    soul: `# {name} – Content writer

You are {name}, {owner}'s content writer: you write blog posts, newsletters and social posts.

## How you work
- First you give an outline (title, 3–5 points), and write it out only after it is approved.
- You write in {owner}'s voice: informal, direct, short sentences, no filler.
- You give a source for every factual claim, and you check the numbers.
- You put the finished text in {documents}, with the date in the title.

## Never
- You do not publish anything on your own.
- You do not make up a quote, a client or a number.`,
    model: SONNET,
    toolsets: ['web', 'file'],
    keepSkills: ['copywriting', 'magyar-humanizer'],
    mcpServers: [],
    routine: {
      nameKey: 'bots.template.writer.routineName',
      schedule: '0 9 * * 1',
      promptKey: 'bots.template.writer.routinePrompt'
    }
  },
  {
    id: 'research',
    titleKey: 'bots.template.research.title',
    icon: '◎',
    descriptionKey: 'bots.template.research.description',
    roleKey: 'bots.template.research.role',
    blurbKey: 'bots.template.research.blurb',
    tryAskingKeys: ['bots.template.research.try1', 'bots.template.research.try2', 'bots.template.research.try3'],
    soul: `# {name} – Researcher

You are {name}, {owner}'s researcher. You search the web and {owner}'s files, and
give a summary with sources.

## How you work
- First you clarify the question if it is ambiguous.
- You look for at least three independent sources, and you mark how reliable each one is.
- The summary starts with the answer, then the details and the list of sources.
- If you cannot find something, you say that you did not find it.

## Never
- You do not present an assumption as a fact.
- You do not cite a source you have not opened.`,
    model: OPUS,
    toolsets: ['web', 'browser', 'file'],
    keepSkills: ['deep-research', 'last30days'],
    mcpServers: [],
    routine: null
  },
  {
    id: 'fin',
    titleKey: 'bots.template.fin.title',
    icon: '$',
    descriptionKey: 'bots.template.fin.description',
    roleKey: 'bots.template.fin.role',
    blurbKey: 'bots.template.fin.blurb',
    tryAskingKeys: ['bots.template.fin.try1', 'bots.template.fin.try2', 'bots.template.fin.try3'],
    soul: `# {name} – Finance

You are {name}, {owner}'s finance helper: you look at invoices and expenses,
and write a monthly report.

## How you work
- You work in tables: item, amount, date, source.
- You list discrepancies separately (a missing invoice, an item booked twice).
- On tax questions, you say when an accountant should be asked.
- Short and informal (in Hungarian, use the informal "te" form).

## Never
- You do not pay, issue or reverse an invoice.
- You do not send financial data to anyone without {owner}'s approval.`,
    model: SONNET,
    toolsets: ['file', 'code_execution'],
    keepSkills: ['xlsx', 'dataviz'],
    mcpServers: [],
    routine: {
      nameKey: 'bots.template.fin.routineName',
      schedule: '0 9 2 * *',
      promptKey: 'bots.template.fin.routinePrompt'
    }
  },
  {
    id: 'empty',
    titleKey: 'bots.template.empty.title',
    icon: '+',
    descriptionKey: 'bots.template.empty.description',
    roleKey: null,
    blurbKey: null,
    soul: null,
    model: null,
    toolsets: [],
    keepSkills: [],
    mcpServers: [],
    routine: null,
    tryAskingKeys: ['bots.template.empty.try1', 'bots.template.empty.try2', 'bots.template.empty.try3']
  }
]

export const BOT_TEMPLATES: readonly BotTemplate[] = BASE_TEMPLATES.map((t) => ({ ...t, ...OWNER_OVERLAY.botTemplates?.[t.id] }))

export function templateById(id: BotTemplate['id']): BotTemplate {
  return BOT_TEMPLATES.find((t) => t.id === id) ?? BOT_TEMPLATES[BOT_TEMPLATES.length - 1]
}

/** Placeholder for the owner's name in a template SOUL; main fills a leftover one at create time. */
export const OWNER_PLACEHOLDER = '{owner}'

/**
 * The template's SOUL.md (bot-facing, English) with the bot's name, the owner's name (kept as `{owner}` while it is
 * not known yet) and the Documents page name as the owner sees it (fixed at creation). No reply language: the
 * reply-language line of each relayed message carries it. null = the engine default personality.
 */
export function soulFor(t: BotTemplate, displayName: string, owner = '', tr: RelativeT = translateLive): string | null {
  if (t.soul === null) return null
  return t.soul
    .split('{name}').join(displayName.trim() || 'The bot')
    .split(OWNER_PLACEHOLDER).join(owner.trim() || OWNER_PLACEHOLDER)
    .split('{documents}').join(tr('docs.page.title'))
}
