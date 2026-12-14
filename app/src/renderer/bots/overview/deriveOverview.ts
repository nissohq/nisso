import type { AdminSkill, BotUsage, EnvKey, McpServer, MessagingPlatform, Toolset } from '../../../shared/admin'
import type { BotLifecycle, BotOverview, OverviewRow, SetupStep } from '../../../shared/bots'
import type { SessionListItem } from '../../../shared/chat'
import type { CronJob } from '../../../shared/cron'
import type { BotStatus } from '../../../shared/home'
import { toolsetLabel } from '../../../shared/bot-templates'
import { countsTowardBadge, itemTitle, type InboxItem } from '../../../shared/inbox'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import type { TFunction } from 'i18next'
import { describeCron } from '../../cron/cronExpr'
import { clockOf, shortDate } from '../../cron/dateLabels'
import { relativeTime } from '../../ui/relativeTime'

const liveT = tr as unknown as TFunction

/** Every source may be `null` = its call failed; the rest of the overview is still built (`partial: true`). */
export interface OverviewInput {
  bot: BotStatus
  /** The inbox items of this bot (`who === name`). */
  waiting: InboxItem[] | null
  cron: CronJob[] | null
  skills: AdminSkill[] | null
  platforms: MessagingPlatform[] | null
  mcp: McpServer[] | null
  toolsets: Toolset[] | null
  keys: EnvKey[] | null
  allowlist: string[] | null
  /** This bot's row of `usage(7)`. */
  usage: BotUsage | null
  sessions: SessionListItem[] | null
  /** The profile's SOUL.md text ('' = empty/missing). */
  soul: string | null
  /** Role/description and model of the profile (setup checklist). */
  profile: { description: string | null; model: string | null } | null
  life: BotLifecycle | undefined
  /** Made in this app session (the wizard's "done" page): the checklist shows even when little is missing. */
  justCreated?: boolean
  /** Epoch millis, for tests. */
  nowMs?: number
}


function seconds(v: number | string | null | undefined): number | null {
  if (v == null) return null
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : t / 1000
}

/** "ma 7:00" for today, "dec. 7." otherwise. */
export function dayLabel(ts: number, nowMs: number): string {
  const d = new Date(ts * 1000)
  const now = new Date(nowMs)
  if (d.toDateString() === now.toDateString()) return tr('bots.day.today', { time: clockOf(d.getTime(), liveLang()) })
  return shortDate(d.getTime(), liveLang())
}

const FAILED = /fail|error|hiba/i // matches the engine's execution status, not UI text

/** "Monday 8:00" from the cron expression when it reads, else the server's display text (never a raw "0 8 * * 1"). */
export function scheduleText(job: CronJob): string {
  const expr = job.schedule?.expr?.trim() ?? ''
  const nice = expr ? describeCron(expr, liveT, liveLang()) : ''
  if (nice && nice !== expr) return nice
  return job.schedule_display || job.schedule?.display || ''
}

function routineRow(job: CronJob, paused: boolean, nowMs: number): OverviewRow {
  const next = seconds(job.next_run_at)
  const last = seconds(job.last_run_at)
  const sub = [scheduleText(job), job.enabled && next ? tr('bots.overview.next', { when: dayLabel(next, nowMs) }) : null].filter(Boolean).join(' · ')
  const row: OverviewRow = { kind: 'routine', title: job.name || job.prompt.slice(0, 40) || job.id, sub: sub || undefined }
  if (paused) row.badge = { text: tr('bots.overview.badge.paused'), tone: 'warn', paused: true }
  else if (!job.enabled) row.badge = { text: tr('bots.overview.badge.off'), tone: 'muted' }
  else if (last) {
    const failed = FAILED.test(job.latest_execution?.status ?? '') || (job.latest_execution == null && !!job.last_error)
    row.badge = failed ? { text: `✗ ${dayLabel(last, nowMs)}`, tone: 'danger' } : { text: `✓ ${dayLabel(last, nowMs)}`, tone: 'ok' }
  }
  return row
}

function channelRows(platforms: MessagingPlatform[], paused: boolean, gatewayUp: boolean | undefined): OverviewRow[] {
  const rows: OverviewRow[] = []
  for (const p of platforms) {
    if (!p.configured && !p.enabled) continue
    let badge: NonNullable<OverviewRow['badge']>
    if (paused) badge = { text: tr('bots.overview.badge.paused'), tone: 'warn', paused: true }
    else if (!p.enabled) badge = { text: tr('bots.overview.badge.off'), tone: 'muted' }
    else if (!(gatewayUp ?? p.gatewayRunning)) badge = { text: tr('bots.overview.badge.gatewayDown'), tone: 'muted' }
    else if (p.errorMessage || /error|fatal|fail/i.test(p.state)) badge = { text: tr('bots.overview.badge.error'), tone: 'danger' }
    else badge = { text: tr('bots.overview.badge.connected'), tone: 'ok' }
    rows.push({ kind: 'channel', title: p.name, sub: badge.tone === 'danger' ? p.errorMessage ?? undefined : undefined, badge })
  }
  return rows
}

const list = (names: string[], max: number): string => (names.length > max ? `${names.slice(0, max).join(', ')}, …` : names.join(', '))

export function deriveOverview(i: OverviewInput): BotOverview {
  const nowMs = i.nowMs ?? Date.now()
  const paused = !!i.life?.paused
  // `null` = the call failed for real; a source that is just empty (or 404 on a fresh profile) arrives as empty.
  // A failed usage row only hides the week, it is not "missing data".
  const partial = [i.waiting, i.cron, i.skills, i.platforms, i.mcp, i.toolsets, i.keys, i.allowlist, i.sessions].some((s) => s === null)

  // ---- Most ----
  const now: OverviewRow[] = []
  if (paused) {
    now.push({ kind: 'paused', title: tr('bots.group.paused'), sub: i.life?.pausedAt ? tr('bots.overview.since', { when: dayLabel(i.life.pausedAt / 1000, nowMs) }) : undefined, action: { label: tr('bots.actions.resume'), target: { section: 'overview' } } })
  } else if ((i.bot.state === 'working' || i.bot.state === 'stuck') && i.bot.task) {
    now.push({
      kind: 'task',
      title: i.bot.task,
      sub: i.bot.state === 'working' && i.bot.lastActive ? `${relativeTime(i.bot.lastActive, nowMs)}` : i.bot.state === 'stuck' ? tr('bots.group.stuck') : undefined,
      badge: i.bot.state === 'stuck' ? { text: tr('bots.overview.badge.stuck'), tone: 'danger' } : undefined
    })
  }
  const nowS = Math.floor(nowMs / 1000)
  for (const w of i.waiting ?? []) {
    if (!countsTowardBadge(w, nowS)) continue
    const answer = w.kind === 'ask' || w.kind === 'blocked'
    now.push({ kind: 'waiting', title: itemTitle(w), sub: tr('bots.overview.needsYou'), action: { label: answer ? tr('bots.overview.answer') : tr('bots.overview.review'), target: { inbox: w.key } } })
  }

  // ---- Does ----
  const does: OverviewRow[] = []
  for (const j of i.cron ?? []) does.push(routineRow(j, paused, nowMs))
  if (i.cron && i.cron.length === 0) does.push({ kind: 'routine', title: tr('bots.overview.noRoutine'), badge: undefined, empty: true })
  const on = (i.skills ?? []).filter((s) => s.enabled)
  if (on.length > 0) {
    const names = [...on].sort((a, b) => b.usage - a.usage).map((s) => s.name)
    does.push({ kind: 'skills', title: tr('bots.overview.skillsOn', { count: on.length }), sub: list(names, 3), action: { label: tr('bots.overview.skillsLink'), target: { section: 'skills' } } })
  }

  // ---- Reaches ----
  const reaches: OverviewRow[] = []
  if (i.platforms) {
    const ch = channelRows(i.platforms, paused, i.life?.gatewayRunning)
    if (ch.length === 0) reaches.push({ kind: 'channel', title: tr('bots.overview.noChannel'), empty: true })
    reaches.push(...ch)
  }
  const mcpOn = (i.mcp ?? []).filter((s) => s.enabled)
  if (mcpOn.length > 0) {
    const excluded = mcpOn.flatMap((s) => (s.tools?.exclude ?? []).map((t) => tr('bots.overview.excluded', { server: s.name, tool: t })))
    reaches.push({ kind: 'mcp', title: `MCP: ${mcpOn.map((s) => s.name).join(', ')}`, sub: excluded.length ? excluded.join(', ') : undefined })
  }
  const tsOn = (i.toolsets ?? []).filter((t) => t.enabled)
  if (tsOn.length > 0) {
    const missing = tsOn.find((t) => !t.configured)
    reaches.push({
      kind: 'toolsets',
      title: tsOn.map((t) => toolsetLabel(t.name)).join(', '),
      sub: tr('bots.overview.toolsetsOn', { count: tsOn.length }),
      badge: missing ? { text: tr('bots.overview.keyMissing', { name: toolsetLabel(missing.name) }), tone: 'warn' } : undefined
    })
  }
  const setKeys = (i.keys ?? []).filter((k) => k.isSet)
  if (setKeys.length > 0) reaches.push({ kind: 'keys', title: tr('bots.overview.keysSet', { count: setKeys.length }), sub: list(setKeys.map((k) => k.key), 3) })

  // ---- Asks before ----
  const asksBefore: OverviewRow[] = []
  if (i.allowlist) {
    asksBefore.push({
      kind: 'approval',
      title: tr('bots.overview.approvalOnly'),
      sub: i.allowlist.length ? tr('bots.overview.exceptAllowed', { count: i.allowlist.length, list: list(i.allowlist, 2) }) : undefined,
      action: { label: tr('bots.section.tools'), target: { section: 'tools' } }
    })
  }
  for (const s of mcpOn) for (const t of s.tools?.exclude ?? []) asksBefore.push({ kind: 'approval', title: tr('bots.overview.never', { server: s.name, tool: t }), sub: tr('bots.overview.excludedTool') })

  // ---- week, setup, recent ----
  const week =
    i.usage && !i.usage.failed
      ? { turns: i.usage.sessions, tokens: i.usage.tokens, toolCalls: i.usage.toolCalls, cost: i.usage.costUsd > 0 ? i.usage.costUsd : null }
      : null

  const setup = setupSteps(i, tsOn.length, mcpOn.map((m) => m.name))
  const recent = [...(i.sessions ?? [])]
    .sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
    .slice(0, 3)
    .map((s) => ({ id: s.id, title: s.title || s.preview || tr('sessions.untitled'), lastActive: s.lastActive ?? 0 }))

  return { now, does, reaches, asksBefore, week, setup, recent, partial }
}

/**
 * The new-bot checklist (BotCreate-12/13): Name and role, Standing instructions, Model, Tools, Channel, Scheduled
 * job, First conversation. Shown for a bot made in this app session, and for any bot that still looks unfinished
 * (empty SOUL, or neither a channel nor a routine) — never while the sources it needs are unknown.
 */
function setupSteps(i: OverviewInput, toolsOn: number, mcpOn: string[]): SetupStep[] | null {
  if (i.platforms === null || i.cron === null) return null
  const channels = i.platforms.filter((p) => p.enabled && p.configured)
  const hasChannel = channels.length > 0
  const routine = i.cron[0]
  const soulEmpty = i.soul !== null && i.soul.trim() === ''
  // A bot already in use (talked to, working, asking, used this week) is past setup: its overview leads with
  // Now/Does like the mockup's working bots, even if its SOUL is empty. The checklist is for new bots.
  const inUse = (i.sessions ?? []).length > 0 || (i.waiting ?? []).length > 0 || (i.usage?.sessions ?? 0) > 0 || i.bot.state === 'working'
  if (!i.justCreated && (i.bot.name === 'default' || inUse || (!soulEmpty && (hasChannel || !!routine)))) return null
  const skillsOn = (i.skills ?? []).filter((s) => s.enabled).length
  const toolsSub = [tr('bots.create.toolCount', { count: toolsOn }), i.skills ? tr('bots.wizard.tplMeta.skills', { count: skillsOn }) : '', mcpOn.length ? `MCP: ${mcpOn.join(', ')}` : ''].filter(Boolean).join(' · ')
  const chatted = (i.sessions ?? []).length > 0
  return [
    { key: 'role', label: tr('bots.setup.role'), done: !!i.profile?.description?.trim(), section: 'personality' },
    { key: 'soul', label: tr('bots.setup.soul'), done: i.soul !== null && !soulEmpty, section: 'personality', sub: tr('bots.setup.soulDone') },
    { key: 'model', label: tr('bots.setup.model'), done: !!i.profile?.model, section: 'model', sub: i.profile?.model ?? undefined },
    { key: 'tools', label: tr('bots.setup.tools'), done: toolsOn > 0, section: 'tools', sub: toolsSub },
    { key: 'channel', label: tr('bots.setup.channel'), done: hasChannel, section: 'messaging', sub: channels.map((p) => p.name).join(', ') },
    {
      key: 'routine',
      label: tr('bots.setup.routine'),
      done: !!routine,
      section: 'cron',
      ...(routine ? { sub: [routine.name || routine.id, scheduleText(routine)].filter(Boolean).join(' · '), job: { id: routine.id, profile: routine.profile || i.bot.name } } : {})
    },
    { key: 'chat', label: tr('bots.setup.chat'), done: chatted, section: 'conversations' }
  ]
}
