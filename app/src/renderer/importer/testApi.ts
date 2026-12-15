// Test-only: a mocked window.nisso for the import screens (named so the i18n literal guard treats it as test support).
import { vi } from 'vitest'
import type { ImportAgent, ImportChoice, ImportHindsight, ImportResult, ImportSource, ImportState } from '../../shared/importer'
import type { NissoApi } from '../../shared/ipc'

export const OLD: ImportSource = { kind: 'hermes', path: '/Users/anna/.old' }
export const CLAW: ImportSource = { kind: 'openclaw', path: '/Users/anna/.claw' }
export const IDLE: ImportState = { status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null }

export const agentOf = (o: Partial<ImportAgent> = {}): ImportAgent => ({
  id: 'default',
  main: true,
  name: 'Office Anna',
  description: '',
  hasSoul: true,
  skills: [
    { id: 'invoices', name: 'Invoices', bundled: false },
    { id: 'notes', name: 'Notes', bundled: false },
    { id: 'stock', name: 'Built-in', bundled: true }
  ],
  mcp: [
    { name: 'files', needsKeys: false, usesSourcePath: true },
    { name: 'crm', needsKeys: true, usesSourcePath: false }
  ],
  memories: { files: 10, nisso: 2 },
  sessions: { people: 120, automatic: 30, people90d: 40 },
  sessionsError: null,
  schedules: 3,
  tasks: 0,
  telegram: true,
  channels: [],
  problems: [],
  hindsight: null,
  isGone: false,
  hasBot: false,
  ...o
})

export const devOf = (o: Partial<ImportAgent> = {}): ImportAgent => agentOf({ id: 'dev', main: false, name: 'Developer', telegram: false, schedules: 0, ...o })

type ResultAgent = ImportResult['agents'][number]
export const resultOf = (...agents: Partial<ResultAgent>[]): ImportResult => ({
  agents: agents.map((a) => ({ id: 'default', name: 'Office Anna', bot: 'default', done: {}, skipped: [], warnings: [], ...a }))
})
export const stateOf = (o: Partial<ImportState> = {}): ImportState => ({ ...IDLE, status: 'running', phase: 'conversations', agent: 'default', done: 12, total: 48, result: resultOf({}), ...o })

/** window.nisso with the import's methods. `push` is what the main process sends while a run goes on. */
export function mockImportApi(o: { sources?: ImportSource[]; agents?: ImportAgent[]; hindsight?: Record<string, ImportHindsight>; state?: ImportState; extra?: Record<string, unknown> } = {}) {
  let state = o.state ?? IDLE
  const subs = new Set<(s: ImportState) => void>()
  const opens = new Set<() => void>()
  const push = (s: ImportState) => {
    state = s
    for (const cb of [...subs]) cb(s)
  }
  const api = {
    importSources: vi.fn(async () => o.sources ?? [OLD]),
    importPickFolder: vi.fn(async (): Promise<ImportSource | null> => null),
    importScan: vi.fn(async (_s: ImportSource) => o.agents ?? [agentOf(), devOf()]),
    importHindsight: vi.fn(async (_s: ImportSource): Promise<Record<string, ImportHindsight>> => o.hindsight ?? {}),
    importStart: vi.fn(async (_c: ImportChoice) => {
      push(stateOf())
      return state
    }),
    importCancel: vi.fn(async () => {
      push({ ...IDLE, status: 'cancelled', result: state.result })
      return state
    }),
    importState: vi.fn(async () => state),
    onImportState: vi.fn((cb: (s: ImportState) => void) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    }),
    onOpenImport: vi.fn((cb: () => void) => {
      opens.add(cb)
      return () => void opens.delete(cb)
    }),
    engineInfo: vi.fn(async () => ({ memoryBackend: 'nisso' })),
    ...o.extra
  }
  window.nisso = api as unknown as NissoApi
  return { api, push, openFromMain: () => opens.forEach((cb) => cb()) }
}

/** A promise that the test settles. */
export function pending<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)))
  return { promise, resolve, reject }
}
