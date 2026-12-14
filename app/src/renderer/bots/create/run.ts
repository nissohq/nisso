// The running create, outside React: the wizard can be closed ("Run in background") and reopened while main keeps going.
import { adminErrorText } from '../../../shared/admin'
import type { CreateBotInput, CreateBotResult, CreateProgress, CreateStep } from '../../../shared/bots'
import { TOKEN_RE } from './draft'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { intlTag, type Lang } from '../../../shared/i18n/lang'

export const STEPS: readonly CreateStep[] = ['profile', 'soul', 'model', 'access', 'channel', 'gateway', 'routine', 'appMcp']

export interface CreateRun {
  input: CreateBotInput
  steps: CreateProgress[]
  /** null while main is still working. */
  result: CreateBotResult | null
  /** The IPC call itself failed (not a step). */
  error: string | null
  /** A retry from the error view is running. */
  retrying: boolean
}

let run: CreateRun | null = null
const listeners = new Set<() => void>()
let doneHandler: ((r: CreateRun) => void) | null = null

const emit = () => {
  for (const l of listeners) l()
}
const update = (patch: Partial<CreateRun>) => {
  if (!run) return
  run = { ...run, ...patch }
  emit()
}
const setStep = (p: CreateProgress) => {
  if (!run) return
  const steps = run.steps.map((s) => (s.step === p.step ? p : s))
  update({ steps, ...(run.result ? { result: { ...run.result, steps } } : {}) })
}

export const createRunStore = {
  get: (): CreateRun | null => run,
  subscribe(fn: () => void): () => void {
    listeners.add(fn)
    return () => void listeners.delete(fn)
  },
  /** Called once a run finishes (result or error); the wizard sets it while it is open, the toast otherwise. */
  onDone(fn: ((r: CreateRun) => void) | null): void {
    doneHandler = fn
  },
  clear(): void {
    run = null
    emit()
  }
}

export const failedSteps = (r: CreateRun): CreateProgress[] => r.steps.filter((s) => s.status === 'failed')

/** Starts the create in main; progress pushes update the store. */
export async function startCreate(input: CreateBotInput): Promise<void> {
  run = { input, steps: STEPS.map((step) => ({ id: input.id, step, status: 'pending' })), result: null, error: null, retrying: false }
  emit()
  const off = window.nisso.onBotCreateProgress?.((p) => {
    if (p.id === input.id) setStep(p)
  })
  try {
    const result = await window.nisso.botCreate(input)
    if (run?.input === input) update({ result, steps: result.steps })
  } catch (e) {
    if (run?.input === input) update({ error: adminErrorText(e) || tr('bots.run.notStarted') })
  } finally {
    off?.()
  }
  if (run?.input === input) doneHandler?.(run)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** Test hook: no real waiting between polls. */
export const timing = { pollMs: 2_000, polls: 10 }

/** Gateway start, then wait for Telegram like main does; the gateway step shows the outcome. */
async function gatewayAgain(id: string): Promise<boolean> {
  setStep({ id, step: 'gateway', status: 'running' })
  const t0 = Date.now()
  const fail = (detail: string) => {
    setStep({ id, step: 'gateway', status: 'failed', detail, ms: Date.now() - t0 })
    return false
  }
  try {
    await window.nisso.botGatewayStart(id)
    for (let i = 0; i < timing.polls; i++) {
      await sleep(timing.pollMs)
      const tg = (await window.nisso.adminMessagingPlatforms(id).catch(() => null))?.find((p) => p.id === 'telegram')
      if (tg?.state === 'connected') {
        setStep({ id, step: 'gateway', status: 'done', detail: tr('bots.create.telegramConnected'), ms: Date.now() - t0 })
        return true
      }
      if (tg && (tg.errorMessage || /fatal|error|failed/i.test(tg.state))) {
        const msg = tg.errorMessage || tg.state
        return fail(/conflict/i.test(msg) ? tr('bots.create.telegramConflict', { message: msg }) : tr('bots.create.telegramStopped', { message: msg }))
      }
    }
    return fail(tr('bots.create.telegramTimeout'))
  } catch (e) {
    return fail(adminErrorText(e) || tr('bots.run.gatewayNotStarted'))
  }
}

async function guarded(fn: () => Promise<unknown>): Promise<void> {
  if (!run || run.retrying) return
  update({ retrying: true })
  try {
    await fn()
  } finally {
    update({ retrying: false })
  }
}

/** "Retry": the gateway again (the profile already exists: never the create). */
export const retryGateway = (id: string) => guarded(() => gatewayAgain(id))

/** "Replace the token": the new token, then the gateway again. */
export const replaceToken = (id: string, token: string) =>
  guarded(async () => {
    if (!TOKEN_RE.test(token.trim())) {
      setStep({ id, step: 'channel', status: 'failed', detail: tr('bots.run.badToken') })
      return
    }
    setStep({ id, step: 'channel', status: 'running' })
    try {
      await window.nisso.adminUpdatePlatform('telegram', { enabled: true, env: { TELEGRAM_BOT_TOKEN: token.trim() } }, id)
      setStep({ id, step: 'channel', status: 'done', detail: tr('bots.run.tokenSaved') })
    } catch (e) {
      setStep({ id, step: 'channel', status: 'failed', detail: adminErrorText(e) })
      return
    }
    await gatewayAgain(id)
  })

/** "Continue without a channel": Telegram off for the bot; channel and gateway count as skipped. */
export const dropChannel = (id: string) =>
  guarded(async () => {
    try {
      await window.nisso.adminUpdatePlatform('telegram', { enabled: false }, id)
    } catch (e) {
      // The token stays on and keeps clashing: say so instead of reporting "skipped".
      setStep({ id, step: 'channel', status: 'failed', detail: tr('bots.run.telegramOffFailed', { error: adminErrorText(e) || tr('errors.screen.unknownReason') }) })
      return
    }
    setStep({ id, step: 'channel', status: 'skipped', detail: tr('bots.create.noChannel') })
    setStep({ id, step: 'gateway', status: 'skipped', detail: tr('bots.create.gatewayNotNeeded') })
  })

/** "0,8 mp" / "0.8s" */
/** The language's decimal separator, read from Intl (no digit grouping involved). */
const decimalSymbol = (lang: Lang): string =>
  new Intl.NumberFormat(intlTag(lang)).formatToParts(1.5).find((p) => p.type === 'decimal')?.value ?? '.'

export const secs = (ms: number | undefined): string =>
  ms === undefined ? '' : tr('bots.create.secs', { s: (ms / 1000).toFixed(1).replace('.', decimalSymbol(liveLang())) })
