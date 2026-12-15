/** Runs the Python helper that reads another assistant's install (engine/importer/nisso_import.py; its docstring is the
 * contract) on the active core pack's Python. */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import * as z from 'zod'
import type { ImportAgent, ImportHindsight, ImportSource, SessionsError } from '../../shared/importer'
import { LocalizedError } from '../../shared/i18n/errors'
import { childEnv } from '../engine/env'
import { corePython, readPackManifest } from '../engine/pack-manifest'
import { assertBuiltinPath, inside, type BuiltinLayout } from '../engine/paths'
import { readEngineState } from '../engine/state'
import { countHindsight } from './hindsight'

/** What `stage` could not bring, for the result. */
export interface StageReport {
  /** Codes of the parts that could not be read. */
  problems: string[]
  /** Files of a skill that stayed behind; with path "SKILL.md" the whole skill did. */
  leftOut: { skill: string; path: string }[]
  /** File names and codes of what Nisso has no place for. */
  notBrought: string[]
}

/** What came of the boards' tasks. nisso_import.py says what each one means. */
export interface TasksReport {
  tasks: number
  existing: number
  paused: number
  unassigned: number
  modelsCleared: number
  lostFiles: number
  /** Names of boards. */
  unreadable: string[]
  archived: string[]
}

export interface SessionsReport {
  /** How many conversations are in the file. */
  count: number
  /** Ids of the conversations that could not be read. */
  failed: string[]
  /** Why a part of them is missing as a whole. */
  error: SessionsError | null
}

/** Every call fails with an `importer.*` LocalizedError, `importer.cancelled` after an abort. An abort, a timeout and the
 * app's exit end the helper at once; what it had written to `out` stays for the caller to remove. `out` must be in
 * `layout.importDir`. */
export interface ImportHelper {
  /** The agents with `hindsight: null`, so that no server holds up the list. */
  scan(s: ImportSource, signal?: AbortSignal): Promise<ImportAgent[]>
  /** By agent id. `agents`: all ids of the scan, since a bank that several use is counted once. Never fails because of
   * a server; rejects only when aborted. */
  hindsight(s: ImportSource, agents: string[], signal?: AbortSignal): Promise<Record<string, ImportHindsight>>
  /** Writes the folder `out`, which must be new or empty. */
  stage(s: ImportSource, agent: string, out: string, keys: boolean, signal?: AbortSignal): Promise<StageReport>
  /** Writes the file `out`, one conversation per line. `since` is in seconds. */
  sessions(s: ImportSource, agent: string, out: string, o: { since: number | null; automatic: boolean }, signal?: AbortSignal): Promise<SessionsReport>
  /** Copies the tasks of all boards into the engine's home. `bots`: the bot that each agent became. An abort leaves each board
   * as a whole or not at all. */
  tasks(s: ImportSource, bots: Record<string, string>, signal?: AbortSignal): Promise<TasksReport>
  /** Ids of the conversations the user deleted in Nisso, from its own database `db`. */
  retired(db: string, signal?: AbortSignal): Promise<string[]>
}

const MINUTE = 60_000
/** For installs of tens of gigabytes on a slow disk. They only end a run that hangs. */
const TIMEOUT_MS = { scan: 15 * MINUTE, stage: 30 * MINUTE, sessions: 90 * MINUTE, tasks: 30 * MINUTE, retired: 5 * MINUTE }
type Command = keyof typeof TIMEOUT_MS

/** The content goes to files; the answer is names and ids only, so this is never reached by a sane one. */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024

/** The helper's error codes that have a text of their own. The others (usage, bad_path, …) are our mistakes. */
const ERROR_CODES: Record<string, string> = {
  no_source: 'importer.noSource',
  no_agent: 'importer.noAgent',
  newer_schema: 'importer.newerVersion',
  unreadable: 'importer.unreadable',
  engine: 'importer.engineMissing'
}

/** The folder of nisso_import.py: an extra resource of the packaged app, else the one in the checkout. */
export function importerScriptDir(app: { isPackaged: boolean; getAppPath(): string }, resourcesPath: string = process.resourcesPath): string {
  return app.isPackaged ? join(resourcesPath, 'engine-importer') : join(app.getAppPath(), 'engine', 'importer')
}

const sessionsError = z
  .string()
  .nullish()
  .transform((c): SessionsError | null => (!c ? null : c === 'newer_schema' ? 'newerVersion' : 'unreadable'))

const ScanAnswer = z.object({
  agents: z.array(
    z
      .object({
        id: z.string().min(1),
        main: z.boolean(),
        name: z.string(),
        description: z.string(),
        has_soul: z.boolean(),
        skills: z.array(z.object({ id: z.string(), name: z.string(), bundled: z.boolean() })),
        mcp: z.array(
          z
            .object({ name: z.string(), needs_keys: z.boolean(), uses_source_path: z.boolean() })
            .transform((m) => ({ name: m.name, needsKeys: m.needs_keys, usesSourcePath: m.uses_source_path }))
        ),
        memories: z.object({ files: z.number(), nisso: z.number() }),
        sessions: z
          .object({ people: z.number(), automatic: z.number(), people_90d: z.number() })
          .transform((s) => ({ people: s.people, automatic: s.automatic, people90d: s.people_90d })),
        sessions_error: sessionsError,
        schedules: z.number(),
        tasks: z.number(),
        telegram: z.boolean(),
        channels: z.array(z.string()),
        problems: z.array(z.string())
      })
      .transform(({ has_soul, sessions_error, ...a }): ImportAgent => ({ ...a, hasSoul: has_soul, sessionsError: sessions_error, hindsight: null }))
  )
})
const StageAnswer = z
  .object({ problems: z.array(z.string()), left_out: z.array(z.object({ skill: z.string(), path: z.string() })), not_brought: z.array(z.string()) })
  .transform((a): StageReport => ({ problems: a.problems, leftOut: a.left_out, notBrought: a.not_brought }))
const SessionsAnswer = z
  .object({ sessions: z.number(), failed: z.array(z.string()), sessions_error: sessionsError })
  .transform((a): SessionsReport => ({ count: a.sessions, failed: a.failed, error: a.sessions_error }))
const TasksAnswer = z
  .object({
    ...{ tasks: z.number(), existing: z.number(), paused: z.number(), unassigned: z.number(), models_cleared: z.number(), lost_files: z.number() },
    ...{ unreadable: z.array(z.string()), archived: z.array(z.string()) }
  })
  .transform(({ models_cleared, lost_files, ...a }): TasksReport => ({ ...a, modelsCleared: models_cleared, lostFiles: lost_files }))
const RetiredAnswer = z.object({ ids: z.array(z.string()) })

/** `fetchFn` and `timeoutMs` are for tests. */
export function createHelper(layout: BuiltinLayout, scriptDir: string, o: { fetchFn?: typeof fetch; timeoutMs?: number } = {}): ImportHelper {
  async function run<T>(command: Command, args: string[], answer: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new LocalizedError('importer.cancelled')
    const python = activePython(layout)
    if (!python) throw new LocalizedError('importer.engineMissing')
    const work = workFolder(layout)
    try {
      const ended = await runChild(
        python,
        // -B: nothing may be written next to the script, which lies in the signed app.
        ['-I', '-B', join(scriptDir, 'nisso_import.py'), command, ...args, ...(command === 'stage' ? [] : [`--work=${work}`]), `--parent=${process.pid}`],
        { env: childEnv('engine', layout, process.env, {}, { homeShim: true }), cwd: work, timeoutMs: o.timeoutMs ?? TIMEOUT_MS[command], signal, removeOnExit: work }
      )
      return readAnswer(command, ended, answer)
    } finally {
      remove(work)
    }
  }
  // `--name=value`, so that a value that starts with a dash is not taken for an option.
  const from = (s: ImportSource) => [`--kind=${s.kind}`, `--source=${s.path}`]

  return {
    scan: async (s, signal) => (await run('scan', from(s), ScanAnswer, signal)).agents,
    hindsight: (s, agents, signal) => countHindsight(s, agents, o.fetchFn ?? fetch, signal),
    stage: async (s, agent, out, keys, signal) =>
      run('stage', [...from(s), `--agent=${agent}`, `--out=${stagingPath(out, layout)}`, ...(keys ? ['--with-keys'] : [])], StageAnswer, signal),
    sessions: async (s, agent, out, { since, automatic }, signal) =>
      run(
        'sessions',
        [
          ...from(s),
          `--agent=${agent}`,
          `--out=${stagingPath(out, layout)}`,
          ...(since === null ? [] : [`--since=${since}`]),
          ...(automatic ? ['--automatic'] : [])
        ],
        SessionsAnswer,
        signal
      ),
    tasks: async (s, bots, signal) =>
      run('tasks', [...from(s), `--home=${assertBuiltinPath(layout.home, layout)}`, `--bots=${JSON.stringify(bots)}`], TasksAnswer, signal),
    retired: async (db, signal) => (await run('retired', [`--db=${assertBuiltinPath(db, layout)}`], RetiredAnswer, signal)).ids
  }
}

/** The active core pack's interpreter, or null without one. */
function activePython(layout: BuiltinLayout): string | null {
  const id = readEngineState(layout).core.active
  if (!id) return null
  try {
    const dir = layout.runtime(id)
    const python = corePython(dir, readPackManifest(dir))
    return python && fs.existsSync(python) ? python : null
  } catch {
    return null
  }
}

/** A new folder for the helper's copies, which can be gigabytes. */
function workFolder(layout: BuiltinLayout): string {
  try {
    ownerOnlyDir(layout.homeShim, layout)
    return fs.mkdtempSync(join(ownerOnlyDir(layout.importDir, layout), 'work-'))
  } catch (e) {
    if (e instanceof LocalizedError) throw e
    console.error(`Import helper: no work folder (${(e as NodeJS.ErrnoException).code})`)
    throw new LocalizedError('importer.failed')
  }
}

function remove(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch (e) {
    console.error(`Import helper: its work folder is still there (${(e as NodeJS.ErrnoException).code})`)
  }
}

/** `path`, when it lies in the import folder: only the command `tasks` writes into the engine's own home. */
function stagingPath(path: string, layout: BuiltinLayout): string {
  const real = assertBuiltinPath(path, layout)
  const root = assertBuiltinPath(layout.importDir, layout)
  if (real === root || !inside(real, root)) throw new LocalizedError('engine.pathOutside')
  return real
}

function ownerOnlyDir(path: string, layout: BuiltinLayout): string {
  const dir = assertBuiltinPath(path, layout)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  return dir
}

interface Ended {
  why: 'exit' | 'aborted' | 'timeout' | 'tooLong' | 'notStarted'
  stdout: string
  stderr: string
}

/** Resolves only once the child is gone, so its folder can be removed. */
function runChild(
  file: string,
  args: string[],
  o: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; signal?: AbortSignal; removeOnExit: string }
): Promise<Ended> {
  return new Promise((resolve) => {
    // A group of its own: the helper runs the official importer as a child, which has to end with it.
    let child: ChildProcessByStdio<null, Readable, Readable>
    try {
      child = spawn(file, args, { env: o.env, cwd: o.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      // Some failures to start are thrown, others come as an event (below).
      return resolve({ why: 'notStarted', stdout: '', stderr: '' })
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let why: Ended['why'] = 'exit'
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
    const end = (reason: Ended['why']) => {
      if (why === 'exit') why = reason
      kill()
    }
    const onAbort = () => end('aborted')
    // The app's exit does not wait for promises, and a child outlives its parent.
    const onExit = () => {
      kill()
      remove(o.removeOnExit)
    }
    const timer = setTimeout(() => end('timeout'), o.timeoutMs)
    o.signal?.addEventListener('abort', onAbort)
    process.once('exit', onExit)
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_ANSWER_BYTES) end('tooLong')
      else into.push(chunk)
    }
    child.stdout.on('data', collect(out))
    child.stderr.on('data', collect(err))
    child.on('error', () => {
      if (!child.pid) why = 'notStarted'
    })
    child.on('close', () => {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      process.removeListener('exit', onExit)
      resolve({ why, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })
}

function readAnswer<T>(command: Command, ended: Ended, answer: z.ZodType<T>): T {
  if (ended.why === 'aborted') throw new LocalizedError('importer.cancelled')
  let raw: unknown = null
  try {
    raw = JSON.parse(ended.stdout)
  } catch {
    /* it ended before it could answer */
  }
  const r = z.object({ ok: z.boolean(), error: z.string().optional() }).safeParse(raw)
  if (ended.why === 'exit' && r.success && r.data.ok) {
    const parsed = answer.safeParse(raw)
    if (parsed.success) return parsed.data
  }
  const code = r.success && !r.data.ok ? (r.data.error ?? '') : ''
  // Never the raw text, which could hold content or a path: our own code, and the helper's one line of type and place.
  const place = /^nisso_import: (\w{1,60} at (?:[\w.<>-]{1,60}:\d+|\?))$/m.exec(ended.stderr)?.[1]
  console.error(`Import helper: ${command} failed (${[ended.why, /^[a-z_]{1,30}$/.test(code) ? code : 'no answer', place].filter(Boolean).join(', ')})`)
  if (ended.why === 'timeout') throw new LocalizedError('importer.timeout')
  if (ended.why === 'notStarted') throw new LocalizedError('importer.engineMissing')
  throw new LocalizedError((Object.hasOwn(ERROR_CODES, code) && ERROR_CODES[code]) || 'importer.failed')
}
