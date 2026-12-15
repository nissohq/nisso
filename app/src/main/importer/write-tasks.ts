import fs from 'node:fs'
import type { ImportSource } from '../../shared/importer'
import type { BuiltinLayout } from '../engine/paths'
import type { BotMap } from './bot-map'
import type { ImportHelper } from './helper'
import { botDir, type WriterReport } from './stage'

export interface TaskDeps {
  layout: BuiltinLayout
  map: BotMap
  helper: Pick<ImportHelper, 'tasks'>
  /** The ids of all agents of the source, also of those that an earlier run brought. */
  sourceIds: string[]
}

/** Not a board's name: those have no slash. */
export const TASK_FILES = 'tasks/files'

/** Brings the tasks of all boards of the old install, which belong to no single agent. They go from the source right into the
 * engine's boards, without a stage. Nothing comes twice, so it can be called again at any time. */
export async function writeTasks(d: TaskDeps, source: ImportSource, signal: AbortSignal): Promise<WriterReport> {
  const bots = Object.fromEntries(
    d.sourceIds.flatMap((id) => {
      const bot = d.map.get(source, id)
      return bot !== null && fs.existsSync(botDir(d.layout, bot)) ? [[id, bot]] : []
    })
  )
  const r = await d.helper.tasks(source, bots, signal)
  const warnings = [
    { name: 'tasks', code: 'tasksPaused' as const, count: r.paused },
    { name: 'tasks', code: 'unassigned' as const, count: r.unassigned },
    { name: 'tasks', code: 'modelCleared' as const, count: r.modelsCleared }
  ]
  return {
    done: r.tasks,
    skipped: [
      ...(r.existing ? [{ name: 'tasks', reason: 'exists' as const, count: r.existing }] : []),
      ...r.unreadable.map((name) => ({ name, reason: 'unreadable' as const })),
      ...r.archived.map((name) => ({ name, reason: 'deletedHere' as const })),
      ...(r.lostFiles ? [{ name: TASK_FILES, reason: 'unreadable' as const, count: r.lostFiles }] : [])
    ],
    warnings: warnings.filter((w) => w.count > 0)
  }
}
