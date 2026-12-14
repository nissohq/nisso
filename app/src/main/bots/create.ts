import { adminErrorText } from '../../shared/admin'
import { tMain } from '../i18n'
import { currentOwnerName } from '../prefs'
import { OWNER_PLACEHOLDER } from '../../shared/bot-templates'
import {
  CREATE_STEP_LABEL_KEYS,
  checkProfileName,
  NAME_ERROR_KEYS,
  type CreateBotInput,
  type CreateBotResult,
  type CreateProgress,
  type CreateStep
} from '../../shared/bots'
import type { BotDeps } from './deps'
import { currentEngine } from '../engine/current'
import { APP_NAMES } from '../../shared/coexist'

/** "anthropic" → "Anthropic" for the progress line (the engine's own provider names). */
const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter', google: 'Google', nous: 'Nous', ollama: 'Ollama' }
export const providerLabel = (p: string | null | undefined): string => (p ? PROVIDER_NAMES[p] ?? p : '')

export const CREATE_STEPS: readonly CreateStep[] = ['profile', 'soul', 'model', 'access', 'channel', 'gateway', 'routine', 'appMcp']

/** The app's own MCP server key in an engine profile (main/mcp/register.ts). */
const APP_MCP = APP_NAMES.appMcp
const EFFORT_KEYS: Record<string, string> = { low: 'bots.effort.low', medium: 'bots.effort.medium', high: 'bots.effort.high' }
const GATEWAY_POLLS = 10
const GATEWAY_POLL_MS = 2_000

export interface CreateExtras {
  setAvatar(profile: string, dataUrl: string | null): Promise<void>
  appMcp: {
    /** Same gate as at startup: packaged, or NISSO_REGISTER_MCP=1. */
    gate: boolean
    /** The running app MCP's url builder; null = not started yet. */
    urlFor(): ((profile: string) => string) | null
    register(urlFor: (profile: string) => string, profiles: string[]): Promise<{ changed: string[]; failed: string[] }>
  }
  sleep?(ms: number): Promise<void>
}

type Outcome = { status: 'done' | 'skipped' | 'failed'; detail?: string }
class StepFailed extends Error {}

const text = (e: unknown): string => (e instanceof StepFailed ? e.message : adminErrorText(e, (k, o) => tMain(k, o)) || tMain('errors.common.unknown'))
const lines = (s: string): number => s.replace(/\n+$/, '').split('\n').length
const describe = (role: string, blurb: string): string =>
  [role.trim(), blurb.trim()]
    .filter(Boolean)
    .map((x) => x.replace(/[.\s]+$/, ''))
    .map((x) => `${x}.`)
    .join(' ')

/** The Telegram platform after the gateway start: connected, a terminal error, or still coming up. */
function telegramState(p: { state: string; errorMessage: string | null; enabled: boolean } | undefined): 'ok' | 'wait' | { error: string } {
  if (!p) return 'wait'
  if (p.state === 'connected') return 'ok'
  if (p.errorMessage || /fatal|error|failed/i.test(p.state)) {
    const msg = p.errorMessage || p.state
    if (/conflict/i.test(msg)) return { error: tMain('bots.create.telegramConflict', { message: msg }) }
    return { error: tMain('bots.create.telegramStopped', { message: msg }) }
  }
  return 'wait'
}

/**
 * Creates a bot step by step, pushing each step's progress. Only the profile step can stop the run (`created: false`):
 * after it the profile exists, so every later step is best-effort and a failure becomes a warning, never a rollback.
 */
export async function createBot(d: BotDeps, x: CreateExtras, input: CreateBotInput, emit: (p: CreateProgress) => void): Promise<CreateBotResult> {
  const id = String(input?.id ?? '')
  const steps: CreateProgress[] = CREATE_STEPS.map((step) => ({ id, step, status: 'pending' }))
  const warnings: string[] = []
  const sleep = x.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const set = (p: CreateProgress) => {
    steps[CREATE_STEPS.indexOf(p.step)] = p
    emit(p)
  }
  const run = async (step: CreateStep, fn: () => Promise<Outcome>): Promise<Outcome> => {
    set({ id, step, status: 'running' })
    const t0 = Date.now()
    let o: Outcome
    try {
      o = await fn()
    } catch (e) {
      o = { status: 'failed', detail: text(e) }
    }
    set({ id, step, status: o.status, ...(o.detail ? { detail: o.detail } : {}), ms: Date.now() - t0 })
    if (o.status === 'failed') warnings.push(`${tMain(CREATE_STEP_LABEL_KEYS[step])}: ${o.detail ?? ''}`)
    return o
  }

  // 1. profile — the only step that can stop the run.
  let modelError: string | null = null
  let modelLabel = ''
  const shareKeys = input.shareKeys !== false
  const first = await run('profile', async () => {
    await d.guard()
    const existing = (await d.admin.profiles()).map((p) => p.name)
    const name = checkProfileName(String(input.displayName ?? ''), existing)
    // With an id of its own the name must be there and free, but it can be one that makes no id ("日本").
    const ownId = input.profileId !== undefined && (name.ok || (name.reason !== 'empty' && name.reason !== 'taken'))
    const check = ownId ? checkProfileName(String(input.profileId), existing) : name
    if (!check.ok) throw new StepFailed(tMain(NAME_ERROR_KEYS[check.reason], { name: String(input.displayName ?? '').trim() }))
    if (check.id !== id) throw new StepFailed(tMain('bots.create.idMismatch'))
    const model = input.model ?? (await d.admin.modelInfo('default'))
    modelLabel = [model.model, providerLabel(model.provider)].filter(Boolean).join(' · ')
    const src = input.source
    const body: Record<string, unknown> = {
      name: id,
      description: describe(input.role ?? '', input.blurb ?? ''),
      ...(typeof input.soul === 'string' ? { soul: src.kind === 'template' ? input.soul.split(OWNER_PLACEHOLDER).join(currentOwnerName()) : input.soul } : {}),
      clone_from: src.kind === 'template' ? 'default' : src.kind === 'clone' ? src.from : null,
      clone_channels: false,
      ...(Array.isArray(input.keepSkills) && input.keepSkills.length ? { keep_skills: input.keepSkills } : {}),
      ...(model.provider && model.model ? { provider: model.provider, model: model.model } : {}),
      mirror_credentials: shareKeys,
      share_auth: shareKeys
    }
    const r = await d.admin.createProfile(body)
    // A blank bot gets no cloned plugins/: the shipped provider plugins (Claude subscription) go in now.
    currentEngine().ensureProfilePlugins?.(id)
    modelError = r.modelError
    warnings.push(...r.warnings)
    return { status: 'done', detail: `config.yaml, ${tMain(shareKeys ? 'bots.create.keysCopied' : 'bots.create.noKeys')}` }
  })
  if (first.status !== 'done') return { id, created: false, steps, warnings }

  // 2. soul — SOUL and description went with the create; the avatar is a separate write.
  await run('soul', async () => {
    if (input.avatar) await x.setAvatar(id, input.avatar)
    return { status: 'done', detail: typeof input.soul === 'string' && input.soul.trim() ? tMain('bots.create.soulLines', { count: lines(input.soul) }) : tMain('bots.create.defaultSoul') }
  })

  // 3. model
  await run('model', async () => {
    if (modelError) throw new StepFailed(modelError)
    let detail = modelLabel
    if (input.reasoningEffort) {
      await d.admin.setModelEffort(input.reasoningEffort, id)
      const effort = EFFORT_KEYS[input.reasoningEffort]
      detail += ` · ${tMain('bots.create.thinking', { level: effort ? tMain(effort) : input.reasoningEffort })}`
    }
    return { status: 'done', detail }
  })

  // 4. access — toolsets and MCP servers toward what the wizard shows; skills were kept by the create.
  await run('access', async () => {
    const want = input.toolsets ?? {}
    const cur = await d.admin.toolsets(id)
    for (const t of cur) if (t.name in want && want[t.name] !== t.enabled) await d.admin.setToolset(t.name, want[t.name], id)
    const mcpWant = input.mcpEnabled ?? {}
    const servers = await d.admin.mcpServers(id).catch(() => [])
    for (const s of servers) if (s.name in mcpWant && mcpWant[s.name] !== s.enabled && s.source !== 'plugin') await d.admin.setMcpEnabled(s.name, mcpWant[s.name], id)
    const tools = cur.filter((t) => (t.name in want ? want[t.name] : t.enabled)).length
    const skills = await d.admin.skills(id).catch(() => null)
    const mcpOn = servers.filter((s) => s.name !== APP_MCP && (s.name in mcpWant ? mcpWant[s.name] : s.enabled)).map((s) => s.name)
    const parts = [tMain('bots.create.toolCount', { count: tools })]
    if (skills) parts.push(tMain('bots.create.skillCounts', { on: skills.filter((s) => s.enabled).length, off: skills.filter((s) => !s.enabled).length }))
    if (mcpOn.length) parts.push(mcpOn.join(', '))
    return { status: 'done', detail: parts.join(' · ') }
  })

  // 5. channel
  const tg = input.telegram
  await run('channel', async () => {
    if (!tg) return { status: 'skipped', detail: tMain('bots.create.noChannel') }
    const env: Record<string, string> = { TELEGRAM_BOT_TOKEN: tg.token.trim() }
    if (tg.allowedUsers.trim()) env.TELEGRAM_ALLOWED_USERS = tg.allowedUsers.trim()
    if (input.telegramHomeChannel?.trim()) env.TELEGRAM_HOME_CHANNEL = input.telegramHomeChannel.trim()
    await d.admin.updatePlatform('telegram', { enabled: true, env }, id)
    const t = await d.admin.testPlatform('telegram', id)
    if (!t.ok) throw new StepFailed(t.message || tMain('bots.create.tokenRejected'))
    return { status: 'done', detail: tMain('bots.create.tokenSaved') }
  })

  // 6. gateway — only a channel needs it; then wait for Telegram to connect (or fail).
  await run('gateway', async () => {
    if (!tg) return { status: 'skipped', detail: tMain('bots.create.gatewayNotNeeded') }
    await d.guard()
    await d.admin.gatewayStart(id)
    for (let i = 0; i < GATEWAY_POLLS; i++) {
      await sleep(GATEWAY_POLL_MS)
      const st = telegramState((await d.admin.messagingPlatforms(id).catch(() => [])).find((p) => p.id === 'telegram'))
      if (st === 'ok') return { status: 'done', detail: tMain('bots.create.telegramConnected') }
      if (st !== 'wait') throw new StepFailed(st.error)
    }
    throw new StepFailed(tMain('bots.create.telegramTimeout'))
  })

  // 7. routine
  const routine = input.routine
  await run('routine', async () => {
    if (!routine) return { status: 'skipped', detail: tMain('bots.create.skipped') }
    // The owner's routine text as written, like a Routines-page job: no stored reply-language line (it would freeze the
    // name and language and show up as the owner's text); the prompt is in the owner's language anyway.
    const job = await d.cron.cronCreate({ name: routine.name, schedule: routine.schedule, prompt: routine.prompt, deliver: input.routineDeliver || 'local' }, id)
    // The wizard's words ("Monday · 8:00") over the server's display, which may be the bare cron expression.
    const when = (typeof routine.label === 'string' && routine.label.trim()) || (job as { schedule_display?: string })?.schedule_display || routine.schedule
    return { status: 'done', detail: [routine.name, when].join(' · ') }
  })

  // 8. the app's MCP (inbox and document tools), without an app restart.
  await run('appMcp', async () => {
    if (!x.appMcp.gate) return { status: 'skipped', detail: tMain('bots.create.skippedDev') }
    // A clone (or a template copied from a profile) inherits the source's entry, with the source's URL and secret:
    // until it is rewritten, the new bot would act as the source in the inbox. Off until registered.
    const dropInherited = async (): Promise<boolean> => {
      const servers = await d.admin.mcpServers(id).catch(() => [])
      if (!servers.some((s) => s.name === APP_MCP && s.enabled)) return false
      return d.admin.setMcpEnabled(APP_MCP, false, id).then(
        () => true,
        () => false
      )
    }
    const urlFor = x.appMcp.urlFor()
    if (!urlFor) {
      const off = await dropInherited()
      throw new StepFailed(tMain(off ? 'bots.create.mcpNotRunningOff' : 'bots.create.mcpNotRunning'))
    }
    const r = await x.appMcp.register(urlFor, [id])
    if (r.failed.includes(id)) {
      const off = await dropInherited()
      throw new StepFailed(tMain(off ? 'bots.create.mcpFailedOff' : 'bots.create.mcpFailed'))
    }
    if (input.appMcp === false) {
      await d.admin.setMcpEnabled(APP_MCP, false, id)
      return { status: 'done', detail: tMain('bots.create.mcpNoDocs') }
    }
    return { status: 'done', detail: tMain('bots.create.mcpTools') }
  })

  return { id, created: true, steps, warnings }
}
