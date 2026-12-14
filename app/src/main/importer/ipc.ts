import * as z from 'zod'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { ImportSource } from '../../shared/importer'
import { IPC } from '../../shared/ipc'
import { identifySource } from '../engine/import-sources'
import { Choice, Source } from './journal'
import { IDLE, type ImportRun } from './run'
import { logFailure } from './stage'
import type { Importer } from './wiring'

export interface ImportIpcDeps extends Pick<Importer, 'refusal' | 'isGone' | 'hasBot' | 'isMemoryTooOld' | 'hindsight'> {
  run: Pick<ImportRun, 'state' | 'sources' | 'scan' | 'agentsOf' | 'start' | 'cancel'>
  /** Asks the user. Null when it was cancelled. */
  pickFolder(): Promise<string | null>
}

type Handlers = Record<string, (...args: unknown[]) => unknown>

/** The IPC of the import (`import*`, all REMOTE_POLICY 'denied'). The renderer's word is not taken for anything that is read:
 * only an install that was found here, or that the user picked in the dialog, is looked at. Null: this app has no engine of its
 * own. */
export function importHandlers(d: ImportIpcDeps | null): Handlers {
  if (!d) {
    const refuse = () => Promise.reject(new LocalizedError('engine.notBuiltin'))
    return {
      ...Object.fromEntries([IPC.importSources, IPC.importPickFolder, IPC.importScan, IPC.importHindsight, IPC.importStart].map((c) => [c, refuse])),
      [IPC.importCancel]: async () => IDLE,
      [IPC.importState]: async () => IDLE
    }
  }
  const picked = new Set<string>()

  const assertOffered = () => {
    const code = d.refusal()
    if (code) throw new LocalizedError(code)
  }
  const sourceOf = (v: unknown): ImportSource => {
    const r = Source.safeParse(v)
    const isKnown = r.success && (picked.has(r.data.path) || d.run.sources().some((s) => s.path === r.data.path))
    const found = isKnown ? identifySource(r.data.path) : null
    if (!r.success || found?.kind !== r.data.kind) throw new LocalizedError('importer.noSource')
    return found
  }
  /** An error of ours is a code. The text of any other could hold what must not get out. */
  const guarded =
    (fn: (arg: unknown) => Promise<unknown>) =>
    async (arg: unknown): Promise<unknown> => {
      try {
        assertOffered()
        return await fn(arg)
      } catch (e) {
        if (decodeError(e)) throw e
        logFailure('a request failed', e)
        throw new LocalizedError('importer.failed')
      }
    }

  return {
    [IPC.importSources]: guarded(async () => d.run.sources()),
    [IPC.importPickFolder]: guarded(async () => {
      const path = await d.pickFolder()
      if (path === null) return null
      const source = identifySource(path)
      if (!source) throw new LocalizedError('importer.notSource')
      picked.add(source.path)
      return source
    }),
    [IPC.importScan]: guarded(async (v) => {
      const source = sourceOf(v)
      const found = await d.run.scan(source)
      const isMemoryTooOld = d.isMemoryTooOld()
      return found.map((a) => ({ ...a, isGone: d.isGone(source, a.id), hasBot: d.hasBot(source, a.id), isMemoryTooOld }))
    }),
    [IPC.importHindsight]: guarded(async (v) => {
      const source = sourceOf(v)
      return d.hindsight(source, (await d.run.agentsOf(source)).map((a) => a.id))
    }),
    [IPC.importStart]: guarded(async (v) => {
      const r = Choice.safeParse(v)
      if (!r.success || !r.data.agents.length) throw new LocalizedError('importer.failed')
      const source = sourceOf(r.data.source)
      const agents = new Map((await d.run.agentsOf(source)).map((a) => [a.id, a]))
      const isFound = (c: z.infer<typeof Choice>['agents'][number]) => {
        const a = agents.get(c.id)
        return !!a && c.skills.every((id) => a.skills.some((s) => s.id === id)) && c.mcp.every((name) => a.mcp.some((m) => m.name === name))
      }
      if (!r.data.agents.every(isFound) || new Set(r.data.agents.map((c) => c.id)).size < r.data.agents.length) throw new LocalizedError('importer.noAgent')
      assertOffered() // a move can have begun since
      return d.run.start({ ...r.data, source })
    }),
    [IPC.importCancel]: async () => d.run.cancel(),
    [IPC.importState]: async () => d.run.state()
  }
}
