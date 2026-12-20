// The running create, outside React: the wizard can be closed ("Run in background") and reopened while main keeps going.
import { adminErrorText } from '../../../shared/admin'
import type { CreateBotInput, CreateBotResult, CreateProgress, CreateStep } from '../../../shared/bots'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { intlTag, type Lang } from '../../../shared/i18n/lang'

export const STEPS: readonly CreateStep[] = ['profile', 'soul', 'model', 'access', 'routine', 'appMcp']

export interface CreateRun {
  input: CreateBotInput
  steps: CreateProgress[]
  /** null while main is still working. */
  result: CreateBotResult | null
  /** The IPC call itself failed (not a step). */
  error: string | null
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
  run = { input, steps: STEPS.map((step) => ({ id: input.id, step, status: 'pending' })), result: null, error: null }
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

/** "0,8 mp" / "0.8s" */
/** The language's decimal separator, read from Intl (no digit grouping involved). */
const decimalSymbol = (lang: Lang): string =>
  new Intl.NumberFormat(intlTag(lang)).formatToParts(1.5).find((p) => p.type === 'decimal')?.value ?? '.'

export const secs = (ms: number | undefined): string =>
  ms === undefined ? '' : tr('bots.create.secs', { s: (ms / 1000).toFixed(1).replace('.', decimalSymbol(liveLang())) })
