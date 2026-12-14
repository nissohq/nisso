/** The staging folder of one run: `<importDir>/<run id>`, owner-only, since a stage can hold keys. In it, by the agent's
 * number and never its name: `agent-0/` is its stage, `agent-0.sessions.jsonl` its conversations. What is whole has a
 * mark next to it; anything else is from a run that was cut off, and is made again. */
import fs from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import type { AgentChoice } from '../../shared/importer'
import { assertBuiltinPath, type BuiltinLayout } from '../engine/paths'
import { StateFile } from '../state-file'
import type { ImportHelper } from './helper'
import type { Journal } from './journal'
import { logFailure } from './stage'

const DAYS_90 = 90 * 86_400

const Export = z.object({ count: z.number(), failed: z.number(), error: z.enum(['newerVersion', 'unreadable']).nullable() })
/** `failed`: how many conversations could not be read. */
export type Exported = z.infer<typeof Export> & { file: string }

const remove = (path: string) => fs.promises.rm(path, { recursive: true, force: true, maxRetries: 3 })

export class Staging {
  constructor(
    private readonly layout: BuiltinLayout,
    private readonly helper: ImportHelper,
    private readonly run: Journal
  ) {}

  /** The agent's stage. One that is whole is used again; else it is read from the source, with the keys if they were chosen. */
  async stage(c: AgentChoice, signal: AbortSignal): Promise<string> {
    const dir = this.path(c, '')
    const mark = this.path(c, '.complete')
    const agent = this.run.agents.find((a) => a.id === c.id)!
    if (agent.stage && fs.existsSync(mark) && fs.existsSync(dir)) return dir
    await remove(mark)
    await remove(dir)
    agent.stage = await this.helper.stage(this.run.choice.source, c.id, dir, this.run.choice.keys, signal)
    fs.writeFileSync(mark, '', { mode: 0o600 })
    return dir
  }

  /** The agent's conversations. The writer keeps its progress next to the file, so it goes with it. */
  async sessions(c: AgentChoice, signal: AbortSignal): Promise<Exported> {
    const file = this.path(c, '.sessions.jsonl')
    const mark = new StateFile(this.path(c, '.sessions.json'))
    const there = Export.safeParse(mark.read(null))
    if (there.success && fs.existsSync(file)) return { ...there.data, file }
    await this.dropSessions(c)
    const since = c.conversations === '90d' ? Math.floor(this.run.startedAt / 1000) - DAYS_90 : null
    const r = await this.helper.sessions(this.run.choice.source, c.id, file, { since, automatic: c.automatic }, signal)
    const made = { count: r.count, failed: r.failed.length, error: r.error }
    mark.write(made, 0o600)
    return { ...made, file }
  }

  /** Once they are in: they can take up gigabytes. */
  async dropSessions(c: AgentChoice): Promise<void> {
    for (const end of ['.sessions.json', '.sessions.jsonl', '.sessions.jsonl.progress.json']) await remove(this.path(c, end))
  }

  async clean(): Promise<void> {
    try {
      await remove(assertBuiltinPath(join(this.layout.importDir, this.run.runId), this.layout))
    } catch (e) {
      logFailure('the staging folder is still there', e) // the next start of the app removes it
    }
  }

  private path(c: AgentChoice, end: string): string {
    const dir = ownerOnlyDir(join(this.layout.importDir, this.run.runId), this.layout)
    return join(dir, `agent-${this.run.choice.agents.findIndex((a) => a.id === c.id)}${end}`)
  }
}

function ownerOnlyDir(path: string, layout: BuiltinLayout): string {
  const dir = assertBuiltinPath(path, layout)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Removes what earlier runs left behind, also the helper's work folders. Only at the start of the app: what is there is
 * looked up before this returns, so nothing that begins later is touched. */
export async function sweepStaging(layout: BuiltinLayout, keep: string | null): Promise<void> {
  try {
    const root = assertBuiltinPath(layout.importDir, layout)
    const old = fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name !== keep) : []
    for (const name of old) await remove(join(root, name))
  } catch (e) {
    logFailure('old staging folders are still there', e)
  }
}
