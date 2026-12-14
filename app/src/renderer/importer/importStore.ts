import { useSyncExternalStore } from 'react'
import { decodeError } from '../../shared/i18n/errors'
import type { ImportAgent, ImportHindsight, ImportResult, ImportSource, ImportState } from '../../shared/importer'
import { defaultPicks, keptPicks, toChoice, type Picks } from './choice'

/** What was found or chosen so far. It lives outside the components: the screen can be closed and opened again during a
 * scan or a start, and several places show the same run. */
export interface ImportView {
  /** Null until it is known. */
  run: ImportState | null
  /** How the run ended that was seen going on, until the user hides it. */
  ended: 'done' | 'cancelled' | null
  isStopping: boolean
  stopFailed: boolean
  /** The dialog that is open over the app. */
  dialog: 'panel' | 'result' | null

  /** Null until they were looked for. */
  sources: ImportSource[] | null
  /** Why nothing can be brought over here at all. */
  refusal: unknown
  source: ImportSource | null
  /** By path, as far as they were looked at. */
  agentCounts: Record<string, number>
  isScanning: boolean
  isCounting: boolean
  countFailed: boolean
  agents: ImportAgent[] | null
  picks: Picks
  keys: boolean
  isStarting: boolean
  /** Moves on with every start that worked, so that the screen of that moment can go on. */
  startNo: number
  error: unknown
  /** Paths of the sources that something was brought from. */
  brought: string[]
}

const BROUGHT_KEY = 'nisso.import.brought'
/** After this the old assistant may well have changed. */
const SCAN_AGE_MS = 10 * 60_000

function readBrought(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(BROUGHT_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const IDLE: ImportState = { status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null }
const NOTHING_SCANNED = { agents: null, picks: {}, keys: false, isScanning: false, isCounting: false, countFailed: false } satisfies Partial<ImportView>
const initial = (): ImportView => ({
  ...{ run: null, ended: null, isStopping: false, stopFailed: false, dialog: null },
  ...{ sources: null, refusal: null, source: null, agentCounts: {}, isStarting: false, startNo: 0, error: null, brought: readBrought() },
  ...NOTHING_SCANNED
})

let view = initial()
const listeners = new Set<() => void>()
/** Moves on with every scan, so that the answer of an earlier one is dropped. */
let scanNo = 0
let scannedAt = 0
let starting: Promise<void> | null = null
let connectionNo = 0
/** What was ticked when the same source is looked at again. */
let before: { path: string; agents: ImportAgent[]; picks: Picks; keys: boolean } | null = null
/** The source that the run at hand put into `brought`. */
let addedPath: string | null = null
let disconnect: (() => void) | null = null

function set(patch: Partial<ImportView>): void {
  view = { ...view, ...patch }
  for (const l of [...listeners]) l()
}

export const isActive = (s: ImportState | null): boolean => s?.status === 'running' || s?.status === 'waiting'

function setBrought(brought: string[]): void {
  try {
    localStorage.setItem(BROUGHT_KEY, JSON.stringify(brought))
  } catch {
    /* storage unavailable: the same source may be offered again */
  }
  set({ brought })
}

const hasBrought = (r: ImportResult | null): boolean => !!r?.agents.some((a) => a.persona || Object.values(a.done).some((n) => n > 0))

function take(s: ImportState | null | undefined): void {
  if (!s) return
  if (s.status === 'cancelled' && addedPath && !hasBrought(s.result)) setBrought(view.brought.filter((p) => p !== addedPath))
  if (!isActive(s)) addedPath = null
  const isOver = s.status === 'done' || s.status === 'cancelled'
  if (isActive(s)) set({ run: s, ended: null })
  else set({ run: s, isStopping: false, stopFailed: false, ...(isActive(view.run) && { ended: isOver ? (s.status as 'done' | 'cancelled') : null }) })
}

/** Follows the run while anything on the screen shows it. Every call is optional: the phone has none of them. */
function connect(): () => void {
  const no = ++connectionNo
  let wasPushed = false
  const off = window.nisso?.onImportState?.((s) => {
    wasPushed = true
    take(s)
  })
  Promise.resolve()
    .then(() => window.nisso?.importState?.())
    .then((s) => {
      if (no === connectionNo && !wasPushed) take(s)
    })
    .catch(() => no === connectionNo && !wasPushed && take(IDLE))
  return () => {
    connectionNo++
    off?.()
    view = { ...view, run: null }
  }
}

function subscribe(l: () => void): () => void {
  listeners.add(l)
  if (listeners.size === 1) disconnect = connect()
  return () => {
    listeners.delete(l)
    if (listeners.size) return
    disconnect?.()
    disconnect = null
  }
}

export const useImport = (): ImportView => useSyncExternalStore(subscribe, () => view)

export function openImport(dialog: 'panel' | 'result'): void {
  set({ dialog })
}
export const closeImport = (): void => set({ dialog: null })
export const hideEnded = (): void => set({ ended: null })
export const setPicks = (picks: Picks): void => set({ picks })
/** Telegram cannot come without its key. */
export const setKeys = (keys: boolean): void =>
  set({ keys, ...(!keys && { picks: Object.fromEntries(Object.entries(view.picks).map(([id, p]) => [id, { ...p, telegram: false }])) }) })

/** The source to offer next: one that nothing was brought from yet. */
export const nextSource = (v: ImportView): ImportSource | null => v.sources?.find((s) => !v.brought.includes(s.path)) ?? null

/** Looks for sources. Folders that the user chose stay in the list. */
export async function loadSources(): Promise<void> {
  try {
    const found = (await window.nisso.importSources()) ?? []
    const chosen = (view.sources ?? []).filter((s) => !found.some((f) => f.path === s.path))
    set({ sources: [...found, ...chosen], refusal: null })
  } catch (e) {
    set({ refusal: e ?? new Error() })
  }
}

/** When the choice is shown. A scan that goes on, or is fresh, is kept with all that was ticked. */
export async function openPanel(): Promise<void> {
  await loadSources()
  if (view.refusal || view.isStarting || isActive(view.run)) return
  const source = view.source ?? nextSource(view) ?? view.sources?.[0]
  if (!source || (view.source && (view.isScanning || (view.agents && Date.now() - scannedAt < SCAN_AGE_MS)))) return
  await scan(source)
}

export async function scan(source: ImportSource): Promise<void> {
  const no = ++scanNo
  if (view.agents && view.source?.path === source.path) before = { path: source.path, agents: view.agents, picks: view.picks, keys: view.keys }
  else if (before?.path !== source.path) before = null
  set({ ...NOTHING_SCANNED, source, error: null, isScanning: true })
  try {
    const agents = await window.nisso.importScan(source)
    if (no !== scanNo) return
    scannedAt = Date.now()
    set({ isScanning: false, agents, ...(before ? { picks: keptPicks(before, agents), keys: before.keys } : { picks: defaultPicks(agents) }), agentCounts: { ...view.agentCounts, [source.path]: agents.length } })
    await countHindsight()
  } catch (e) {
    if (no === scanNo) set({ isScanning: false, error: e ?? new Error() })
  }
}

/** The counts of the Hindsight memories come after the list: they can take long, or fail alone. */
export async function countHindsight(): Promise<void> {
  const no = scanNo
  const { source } = view
  if (!source || view.isCounting) return
  set({ isCounting: true, countFailed: false })
  let counts: Record<string, ImportHindsight> | null = null
  try {
    counts = (await window.nisso.importHindsight(source)) ?? {}
  } catch {
    /* said below, with a button to try again */
  }
  if (no !== scanNo) return
  const agents = counts && (view.agents?.map((a) => ({ ...a, hindsight: counts[a.id] ?? { state: 'none' as const, count: 0 } })) ?? null)
  set({ isCounting: false, countFailed: !counts, ...(agents && { agents }) })
}

export async function pickFolder(): Promise<void> {
  set({ error: null })
  try {
    const source = await window.nisso.importPickFolder()
    if (!source) return
    if (!view.sources?.some((s) => s.path === source.path)) set({ sources: [...(view.sources ?? []), source] })
    await scan(source)
  } catch (e) {
    set({ error: e ?? new Error() })
  }
}

/** `startNo` moves on when the bots are made; the rest goes on by itself. A second call waits for the first start. */
export function startImport(): Promise<void> {
  if (starting) return starting
  const { source, agents } = view
  if (!source || !agents) return Promise.resolve()
  const choice = toChoice(source, agents, view.picks, view.keys)
  set({ isStarting: true, error: null, ended: null, isStopping: false, stopFailed: false })
  starting = Promise.resolve()
    .then(() => window.nisso.importStart(choice))
    .then(
      (s) => {
        scanNo++
        before = null
        // One that was stopped so early that nothing came takes it out again, see `take`.
        addedPath = view.brought.includes(source.path) ? null : source.path
        if (addedPath) setBrought([...view.brought, source.path])
        // A short run can be over already, and its end was pushed before this answer.
        take(view.ended ? view.run : s)
        const isOver = s?.status === 'done' || s?.status === 'cancelled'
        set({ ...NOTHING_SCANNED, source: null, isStarting: false, startNo: view.startNo + 1, ...(isOver && { ended: s.status as 'done' | 'cancelled' }) })
      },
      async (e) => {
        const isStopped = decodeError(e)?.code === 'importer.cancelled'
        const now = await Promise.resolve(window.nisso.importState?.()).catch(() => null)
        take(now)
        // `cancelled` with a part of it in is worth a word. A start that was refused leaves the choice as it was.
        set({ isStarting: false, isStopping: false, ended: isStopped && now?.status === 'cancelled' ? 'cancelled' : null, error: isStopped ? null : (e ?? new Error()) })
      }
    )
    .finally(() => (starting = null))
  return starting
}

export async function stopImport(): Promise<void> {
  set({ isStopping: true, stopFailed: false })
  try {
    take(await window.nisso.importCancel())
  } catch {
    set({ isStopping: false, stopFailed: true })
  }
}

/** Test hook: as after the start of the app. */
export function resetImportStore(): void {
  scanNo++
  starting = null
  before = null
  addedPath = null
  scannedAt = 0
  view = initial()
}
