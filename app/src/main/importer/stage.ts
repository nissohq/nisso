/** What every writer needs: its report, and safe ways from the stage folder into the engine's home. Names in a stage come
 * from another install, so none of them is trusted as a path. */
import fs from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import { PROFILE_ID } from '../../shared/bots'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ItemWarningCode, SkipReason } from '../../shared/importer'
import { MAIN_BOT } from '../../shared/main-bot'
import { assertBuiltinPath, type BuiltinLayout } from '../engine/paths'

/** Codes and names only, never a value: it ends up in the journal and on the screen. */
export interface WriterReport {
  /** What is there now because of this call. */
  done: number
  /** Also `needsKeys` of something that did come, but without them; `missing` has the names of those values or files.
   * `count`: how many, where a name stands for more than one thing. */
  skipped: { name: string; reason: SkipReason; missing?: string[]; count?: number }[]
  warnings?: WriterWarning[]
}

/** A writer ended before its time, with the code `importer.cancelled`, or one that says why. `report` has what came until
 * then. The same call with the same stage goes on from there, and its report is then about all of it. */
export class WriterStopped extends LocalizedError {
  constructor(
    code: string,
    readonly report: WriterReport
  ) {
    super(code)
  }
}

/** Something to tell of what came, or of why it did not.
 * `usesSourcePath`: an MCP server or a job that needs the old install's folder to stay.
 * `modelCleared`: a job, or `count` open tasks, ran on a model of its own, and now uses the bot's.
 * `fieldsDropped`: settings of a job that have no place here; `detail` has their names.
 * `notPaused`: a job could be neither switched off nor removed, so it may run.
 * `replacedStock`: a skill took the place of the one that ships with the engine, which was set aside.
 * `renamed`: a skill came under the name in `detail`, because the bot has another of its name.
 * `nameClash`: a skill has the same name as another one of the bot, so the bot can load neither by it.
 * `dateDropped`: memories whose date cannot be read came without it; `count` of them.
 * `labelsDropped`: memories came without their tier or keywords, which the chosen memory does not keep; `count` of them.
 * `noCounterpart`: pieces of conversations (images, events of the old assistant) have no place here; `count` of them.
 * `detached`: conversations came without their link to the one they were started from; `count` of them.
 * `partial`: the first `count` parts of a long conversation came, and the rest was refused.
 * `tasksPaused`: open tasks came so that no bot starts them by itself; `count` of them.
 * `unassigned`: open tasks came without a bot, because theirs is not here; `count` of them.
 * `allowedUsersKept`: the bot had a list of allowed Telegram users already, so the old list did not come. */
export interface WriterWarning {
  name: string
  code: ItemWarningCode
  detail?: string
  count?: number
}

/** A bot's folder in the built-in engine's home. */
export function botDir(layout: BuiltinLayout, bot: string): string {
  if (bot === MAIN_BOT) return assertBuiltinPath(layout.home, layout)
  if (!PROFILE_ID.test(bot)) throw new LocalizedError('engine.profileNameInvalid')
  return assertBuiltinPath(join(layout.home, 'profiles', bot), layout)
}

/** The folders and the last name of a relative path, or null when it is none or leads out. */
export function nameParts(path: string): string[] | null {
  const parts = path.split('/')
  return parts.length <= 16 && parts.every((p) => p !== '' && p !== '.' && p !== '..' && !/[\0\\]/.test(p)) ? parts : null
}

/** What is at `root/<parts>` when no link is on the way: `missing`, its stats, or null for a link. */
export function statNoLink(root: string, parts: string[]): fs.Stats | 'missing' | null {
  let path = root
  let stat: fs.Stats | null = null
  for (const part of parts) {
    path = join(path, part)
    try {
      stat = fs.lstatSync(path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw e
    }
    if (stat.isSymbolicLink()) return null
  }
  return stat
}

/** Where `root/<parts>` may be written: its folders are made. Throws when one of them is a link. */
export function targetIn(root: string, parts: string[], layout: BuiltinLayout): string {
  const folders = parts.slice(0, -1)
  const parent = join(assertBuiltinPath(root, layout), ...folders)
  if (assertBuiltinPath(parent, layout) !== parent) throw new LocalizedError('engine.pathOutside')
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  return join(parent, parts[parts.length - 1])
}

/** A file of the stage, or null when it is missing or not what it should be. */
export function readStageJson<T>(stage: string, name: string, schema: z.ZodType<T>): T | null {
  try {
    const r = schema.safeParse(JSON.parse(fs.readFileSync(join(stage, name), 'utf8')))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

export const StagedConfig = z.object({
  toolsets: z.array(z.string()).nullable(),
  mcp_servers: z.record(z.string(), z.unknown()),
  missing_keys: z.record(z.string(), z.array(z.string())),
  /** All places of a server that hold a key, whether the keys came or not. Not in a stage from before this was said. */
  secret_places: z.record(z.string(), z.array(z.string())).default({})
})

/** For the log: the kind of failure only. Its text could hold a path, a name or a key. */
export function logFailure(what: string, e: unknown): void {
  const code = (e as NodeJS.ErrnoException)?.code
  console.error(`Import: ${what} (${typeof code === 'string' && /^[A-Za-z_]{1,30}$/.test(code) ? code : 'failed'})`)
}
