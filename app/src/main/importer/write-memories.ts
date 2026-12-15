/** Writes an agent's memories into the memory that the user chose. Texts arrive word for word; none of them ever gets into
 * the report, an error or the log. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parse } from 'yaml'
import * as z from 'zod'
import type { MemoryBackend } from '../../shared/engine'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { SkipReason } from '../../shared/importer'
import { assertBuiltinPath, type BuiltinLayout } from '../engine/paths'
import type { HindsightClient } from '../hindsight/client'
import { NissoCliMissing, type RunCli } from '../memory/sink'
import { StateFile } from '../state-file'
import { bankProblem, sourceClient, type SourceBank } from './hindsight'
import { botDir, logFailure, statNoLink, targetIn, WriterStopped, type WriterReport, type WriterWarning } from './stage'

export interface MemoryDeps {
  layout: BuiltinLayout
  /** Resolves once the choice is final: a Hindsight that is still downloading has arrived, or fell back to another. */
  backend(): Promise<MemoryBackend>
  /** `coreRunCli` with a limit of minutes: one call saves up to 200 memories. */
  runCli: RunCli
  /** The banks to read into this bot: those of a fresh `sourceBanks(source, all chosen agents)` whose `agents[0]` is this
   * agent. The very objects, since the key of a server goes with them. */
  banks: SourceBank[]
  /** Nisso's own Hindsight and the bot's bank in it (`engine.hindsight(bot)`). Asked for only when that is the backend.
   * Not `readHindsightConfig`: a bot made since the engine started has no such file, and would get the main bot's bank. */
  target(): Promise<{ client: HindsightClient; bankId: string | null }>
  cancelled?(): boolean
  onProgress?(done: number, total: number): void
  /** For the old servers; for tests. */
  fetchFn?: typeof fetch
}

type Skipped = WriterReport['skipped'][number]
/** What reading the sources found to tell, anew in every run. */
interface Notes {
  skipped: Skipped[]
  warnings: WriterWarning[]
}

interface Item {
  content: string
  /** What the report calls the place it comes from. */
  name: string
  tier?: string
  keywords?: string
  /** In whole seconds. */
  created_at?: number
}
/** `key`: the same for the same source in a later run, see Progress. */
interface Source {
  key: string
  items: Item[]
}

/** How far each source got, by its key, and what came of it. In the stage, one file per backend. */
const Progress = z.object({
  bot: z.string(),
  sources: z.record(z.string(), z.object({ sent: z.number(), done: z.number(), skipped: z.array(z.object({ name: z.string(), reason: z.string(), count: z.number() })) }))
})
type SourceProgress = z.infer<typeof Progress>['sources'][string]

const DATABASE = 'nisso_memory.db'
const FILES = { 'MEMORY.md': { option: 'memory_char_limit', limit: 2200 }, 'USER.md': { option: 'user_char_limit', limit: 1375 } } as const
const FACT_TYPES = ['world', 'experience']
/** The client's largest. */
const PAGE = 200
const PASSES = 5
/** Hindsight calls the model for each text, and gives up a batch after an hour, with all that is in it. A small one is done
 * in minutes, so a Mac that sleeps now and then loses little, and a new conversation soon gets a free slot. */
const BATCH = { nisso: 200, hindsight: 10 }
const BATCH_CHARS = 4_000_000

/**
 * Brings the old Nisso memory, the memory files and the Hindsight facts, in this order: a text that is in two of them comes
 * once, and the row of the database is the one with a date and keywords. Exact repeats only: `duplicate` is one that the source has twice,
 * `exists` one that the bot has already; a difference in case or spaces only is none to the memory of Nisso. `filtered`: the memory's check against planted instructions refused it.
 *
 * In the report a name is a file ("USER.md", "memory/2025-01-02.md"), a bank, or one of these:
 * `nisso_memory.db`: the old Nisso memory; `nisso_memory.db/retracted`: what the agent took back there;
 * `nisso_memory.db/guests`: what guests taught it, which only their share could show and take back;
 * `nisso_memory.db/daily_logs`: digests, and log entries that are not among the memories too (the others come as such);
 * `memory/`: all notes of an agent, when there is no memory to put them in. With a count when it is known.
 *
 * Without a memory only MEMORY.md and USER.md come, each when the bot has none and the engine's limit for it allows.
 * Hindsight keeps neither tier nor keywords (`labelsDropped`), and extracts its own facts from each text with the model.
 *
 * Fails with a WriterStopped: `importer.cancelled`, `importer.engineMissing`, `importer.engineTooOld` or `importer.memoriesFailed`.
 */
export async function writeMemories(d: MemoryDeps, stage: string, bot: string): Promise<WriterReport> {
  const dir = join(assertBuiltinPath(stage, d.layout), 'memories')
  const backend = await d.backend()
  const notes: Notes = { skipped: [], warnings: [] }
  const local = [readDatabase(stage, notes), readEntries(dir, notes)]

  const file = new StateFile(join(dir, `written-${backend}.json`))
  const stored = Progress.safeParse(file.read(null))
  const progress = stored.success && stored.data.bot === bot ? stored.data : { bot, sources: {} as Record<string, SourceProgress> }
  const report = (): WriterReport => {
    const states = Object.values(progress.sources)
    return {
      done: states.reduce((n, s) => n + s.done, 0),
      skipped: grouped([...notes.skipped, ...states.flatMap((s) => s.skipped as Skipped[])]),
      ...(backend !== 'none' && notes.warnings.length ? { warnings: notes.warnings } : {})
    }
  }
  const stopIfCancelled = () => {
    if (d.cancelled?.()) throw new LocalizedError('importer.cancelled')
  }

  try {
    stopIfCancelled()
    if (backend === 'none') {
      withoutMemory(d, dir, bot, local, notes, progress.sources, () => file.write(progress, 0o600), stopIfCancelled)
      return report()
    }
    const sources = [...local]
    for (const bank of d.banks) sources.push(await readBank(d, dir, bank, notes, stopIfCancelled))
    const write = backend === 'nisso' ? nissoWriter(d, dir, bot) : await hindsightWriter(d)
    if (backend === 'hindsight') {
      const labelled = local[0].items.filter((i) => i.keywords || i.tier !== 'warm').length
      if (labelled) notes.warnings.push({ name: DATABASE, code: 'labelsDropped', count: labelled })
    }
    const total = sources.reduce((n, s) => n + s.items.length, 0)
    let passed = sources.reduce((n, s) => n + (progress.sources[s.key]?.sent ?? 0), 0)
    d.onProgress?.(passed, total)

    const seen = new Set<string>()
    const seenAlike = new Set<string>()
    for (const { key, items } of sources) {
      const state = (progress.sources[key] ??= { sent: 0, done: 0, skipped: [] })
      for (const i of items.slice(0, state.sent)) {
        seen.add(i.content.trim())
        seenAlike.add(alike(i.content))
      }
      while (state.sent < items.length) {
        stopIfCancelled()
        const batch = nextBatch(items, state.sent, BATCH[backend])
        const repeats: Item[] = []
        const fresh = batch.filter((i) => {
          const text = i.content.trim()
          if (seen.has(text)) return void repeats.push(i)
          return seen.add(text)
        })
        const outcomes = fresh.length ? await write(fresh) : []
        fresh.forEach((i, n) => {
          // Nisso's memory compares without case and spaces, Hindsight's ids do not.
          if (backend === 'nisso' && outcomes[n] === 'exists' && seenAlike.has(alike(i.content))) outcomes[n] = 'duplicate'
          seenAlike.add(alike(i.content))
        })
        const refused = [...repeats.map((i) => ({ name: i.name, reason: 'duplicate' as const })), ...fresh.flatMap((i, n) => (outcomes[n] ? [{ name: i.name, reason: outcomes[n] }] : []))]
        state.skipped = grouped([...(state.skipped as Skipped[]), ...refused.map((r) => ({ ...r, count: 1 }))]) as SourceProgress['skipped']
        state.done += batch.length - refused.length
        state.sent += batch.length
        file.write(progress, 0o600)
        passed += batch.length
        d.onProgress?.(passed, total)
      }
    }
    return report()
  } catch (e) {
    const code = decodeError(e)?.code ?? ''
    // Also when the cancelling itself made a step fail.
    if (code === 'importer.cancelled' || d.cancelled?.()) throw new WriterStopped('importer.cancelled', report())
    logFailure('memories could not be written', e)
    throw new WriterStopped(isOfEngine(code) ? code : 'importer.memoriesFailed', report())
  }
}

/** As the memory of Nisso compares texts (`normalize_text` in guards.py). */
const alike = (text: string): string => text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()

/** One line per name and reason, in the order they first came. */
function grouped(all: Skipped[]): Skipped[] {
  const groups = new Map<string, Skipped>()
  for (const s of all) {
    const key = JSON.stringify([s.name, s.reason])
    const there = groups.get(key)
    if (!there) groups.set(key, { ...s })
    else if (s.count !== undefined) there.count = (there.count ?? 0) + s.count
  }
  return [...groups.values()]
}

function nextBatch(items: Item[], from: number, size: number): Item[] {
  let end = from
  for (let chars = 0; end < items.length && end - from < size; end++) {
    chars += items[end].content.length
    if (chars > BATCH_CHARS && end > from) break
  }
  return items.slice(from, end)
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

// --- what there is to bring

const YEAR_10000 = 253_402_300_800
/** Whole seconds, or undefined for what is no date, or one before 1970, which the memory refuses. */
const seconds = (v: unknown): number | undefined => (typeof v === 'number' && v >= 0 && v < YEAR_10000 ? Math.floor(v) : undefined)

const given = (v: unknown): boolean => v !== null && v !== undefined && v !== ''
/** Notes, by name, how many of these dates are given but are none that can be kept. */
function noteDates(dated: { name: string; date: unknown }[], notes: Notes): void {
  const bad = new Map<string, number>()
  for (const { name, date } of dated) if (given(date) && seconds(date) === undefined) bad.set(name, (bad.get(name) ?? 0) + 1)
  for (const [name, count] of bad) notes.warnings.push({ name, code: 'dateDropped', count })
}

const StagedEntry = z.object({ content: z.string(), file: z.string(), created_at: z.unknown().optional() })

/** The memory files, as the helper cut them. Blank pieces are nothing to bring. */
function readEntries(dir: string, notes: Notes): Source {
  const name = 'entries.jsonl'
  const items: Item[] = []
  const dates: { name: string; date: unknown }[] = []
  let damaged = 0
  // On \n only: other line breaks can be part of a text.
  for (const line of (readText(join(dir, name), notes.skipped, name) ?? '').split('\n')) {
    if (!line.trim()) continue
    const entry = StagedEntry.safeParse(jsonOf(line))
    if (!entry.success) damaged++
    else if (entry.data.content.trim()) {
      items.push({ content: entry.data.content, name: entry.data.file, created_at: seconds(entry.data.created_at) })
      dates.push({ name: entry.data.file, date: entry.data.created_at })
    }
  }
  noteDates(dates, notes)
  if (damaged) notes.skipped.push({ name, reason: 'unreadable', count: damaged })
  return { key: 'files', items }
}

/** UTF-8 text, or null when there is no such file or it is none, which is then noted. */
function readText(path: string, notes: Skipped[], name: string): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') notes.push({ name, reason: 'unreadable' })
    return null
  }
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The staged copy of an old Nisso memory. Read here and not with the command line's `list`, which knows neither the
 * seconds of a date nor who taught a memory. The database is one agent's, so all rows are, whatever id they have. */
function readDatabase(stage: string, notes: Notes): Source {
  const source: Source = { key: 'database', items: [] }
  const path = join(stage, DATABASE)
  if (!fs.existsSync(path)) return source
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const count = (sql: string) => Number(db!.prepare(`SELECT count(*) AS n FROM ${sql}`).get()!.n)
    const hasAuthor = db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name = 'author'").get() !== undefined
    const own = hasAuthor ? 'author IS NULL' : '1'
    const rows = db.prepare(`SELECT content, tier, keywords, created_at FROM memories WHERE retracted_at IS NULL AND ${own} ORDER BY created_at, id`).all()
    const left = {
      retracted: count('memories WHERE retracted_at IS NOT NULL'),
      guests: count(`memories WHERE retracted_at IS NULL AND NOT (${own})`),
      daily_logs: count('daily_logs WHERE id NOT IN (SELECT daily_log_id FROM daily_log_memory)')
    }
    source.items = rows.map((r) => ({
      content: String(r.content),
      name: DATABASE,
      tier: String(r.tier),
      ...(r.keywords ? { keywords: String(r.keywords) } : {}),
      created_at: seconds(r.created_at)
    }))
    noteDates(rows.map((r) => ({ name: DATABASE, date: r.created_at })), notes)
    for (const [what, n] of Object.entries(left)) if (n) notes.skipped.push({ name: `${DATABASE}/${what}`, reason: 'noCounterpart', count: n })
  } catch (e) {
    logFailure('an old memory could not be read', e)
    notes.skipped.push({ name: DATABASE, reason: 'unreadable' })
  } finally {
    db?.close()
  }
  return source
}

const Facts = z.object({ facts: z.array(z.object({ text: z.string(), at: z.number().optional() })), lost: z.number(), undated: z.number() })

/** A bank's facts. They are kept in the stage once all are read, so a later run has the same ones in the same order. */
async function readBank(d: MemoryDeps, dir: string, bank: SourceBank, notes: Notes, stopIfCancelled: () => void): Promise<Source> {
  const key = `bank-${sha256(`${bank.apiUrl} ${bank.bankId}`).slice(0, 16)}`
  const name = bank.bankId
  const none: Source = { key, items: [] }
  if (bank.elsewhere) {
    notes.skipped.push({ name, reason: 'elsewhere' })
    return none
  }
  const file = new StateFile(join(dir, `${key}.json`))
  const stored = Facts.safeParse(file.read(null))
  let read: z.infer<typeof Facts>
  if (stored.success) read = stored.data
  else {
    try {
      read = await readFacts(sourceClient(bank, { fetchFn: d.fetchFn }), bank.bankId, stopIfCancelled)
    } catch (e) {
      if (decodeError(e)?.code === 'importer.cancelled') throw e
      const problem = bankProblem(e)
      // Not there is not the same as empty: an empty bank answers with an empty list.
      notes.skipped.push({ name, reason: problem === 'empty' ? 'unreadable' : problem })
      return none
    }
    file.write(read, 0o600)
  }
  if (read.undated) notes.warnings.push({ name, code: 'dateDropped', count: read.undated })
  if (read.lost) notes.skipped.push({ name, reason: 'unreadable', count: read.lost })
  return { key, items: read.facts.map((f) => ({ content: f.text, name, created_at: f.at })) }
}

/** All world and experience facts, each once. The server only pages by position, so a change between two pages moves facts
 * over a page's edge. The total shows it: then the list is read again for what is missing. `lost`: facts without a text, or
 * that could not be caught. */
async function readFacts(client: HindsightClient, bank: string, stopIfCancelled: () => void): Promise<z.infer<typeof Facts>> {
  const facts: z.infer<typeof Facts>['facts'] = []
  let lost = 0
  let undated = 0
  let started = false
  const page = async (type: string, offset: number) => {
    for (let attempt = 1; ; attempt++) {
      stopIfCancelled()
      try {
        const r = await client.facts(bank, { type, limit: PAGE, offset })
        started = true
        return r
      } catch (e) {
        // A server that answered before may only be busy.
        if (!started || attempt === 3 || bankProblem(e) !== 'offline') throw e
        await new Promise((r) => setTimeout(r, 500))
      }
    }
  }
  for (const type of FACT_TYPES) {
    const ids = new Set<string>()
    for (let pass = 1; ; pass++) {
      const now = new Set<string>()
      const totals = new Set<number>()
      for (let offset = 0; ; ) {
        const { items, total } = await page(type, offset)
        totals.add(total)
        if (!items.length) break
        offset += items.length
        const before = now.size
        for (const f of items) {
          const id = f.id || `text ${f.text}`
          now.add(id)
          if (ids.has(id)) continue
          ids.add(id)
          if (!f.text.trim()) {
            lost++
            continue
          }
          const at = seconds(Date.parse(f.date ?? '') / 1000)
          if (f.date && at === undefined) undated++
          facts.push({ text: f.text, at })
        }
        // Nothing new: a server that does not go by the position would give this page for ever.
        if (now.size === before) break
      }
      const missing = Math.max(...totals) - now.size
      if (totals.size === 1 && missing <= 0) break
      if (pass === PASSES) {
        lost += Math.max(0, missing)
        break
      }
    }
  }
  return { facts, lost, undated }
}

// --- where it goes

const isOfEngine = (code: string | undefined): code is string => code === 'importer.engineMissing' || code === 'importer.engineTooOld'

/** Takes one batch, and says for each item why it was refused, or null when it is in. */
type Write = (batch: Item[]) => Promise<(SkipReason | null)[]>

const ImportAnswer = z.object({ ok: z.literal(true), refused: z.array(z.object({ line: z.number(), reason: z.string() })) })

function nissoWriter(d: MemoryDeps, dir: string, bot: string): Write {
  const home = botDir(d.layout, bot)
  const file = join(dir, 'batch.jsonl')
  return async (batch) => {
    fs.writeFileSync(file, batch.map(({ content, tier, keywords, created_at }) => JSON.stringify({ content, tier, keywords, created_at })).join('\n'), { mode: 0o600 })
    let stdout: string
    try {
      stdout = (await d.runCli(['import', '--home', home, '--agent', bot, '--jsonl', file, '--exact-duplicates'], '')).stdout
    } catch (e) {
      if (e instanceof NissoCliMissing) throw new LocalizedError('importer.engineMissing')
      throw e
    } finally {
      fs.rmSync(file, { force: true })
    }
    const raw = jsonOf(stdout.trim().split('\n').at(-1) ?? '')
    const answer = ImportAnswer.safeParse(raw)
    if (!answer.success) {
      // A core pack without `--exact-duplicates`. Never tried without it: facts that differ by a date would be lost.
      const old = (raw as { error?: unknown } | null)?.error === 'bad arguments'
      throw new LocalizedError(old ? 'importer.engineTooOld' : 'importer.memoriesFailed')
    }
    const outcomes: (SkipReason | null)[] = batch.map(() => null)
    for (const { line, reason } of answer.data.refused) outcomes[line - 1] = reason === 'duplicate' ? 'exists' : reason === 'rejected_by_content_filter' ? 'filtered' : 'failed'
    return outcomes
  }
}

/** Each text is a document of its own, with an id made from the text: the server replaces a document of the same id, and one
 * that is there is not sent again, since each costs the model's time. */
async function hindsightWriter(d: MemoryDeps): Promise<Write> {
  const { client, bankId } = await d.target()
  if (!bankId) throw new LocalizedError('importer.memoriesFailed')
  type Doc = { content: string; document_id: string; timestamp: string }
  /** The ids of those that the server refuses for what they are. */
  const retain = async (docs: Doc[]): Promise<string[]> => {
    try {
      await client.retain(bankId, docs)
      return []
    } catch (e) {
      if (![400, 413, 422].includes(Number(decodeError(e)?.params.status))) throw e
      if (docs.length === 1) return [docs[0].document_id]
      const half = docs.length >> 1
      return [...(await retain(docs.slice(0, half))), ...(await retain(docs.slice(half)))]
    }
  }
  return async (batch) => {
    const docs = batch.map((i): Doc => ({
      content: i.content,
      document_id: `import-${sha256(i.content.trim())}`,
      // Without one it would count as said today.
      timestamp: i.created_at === undefined ? 'unset' : new Date(i.created_at * 1000).toISOString()
    }))
    const there = await Promise.all(docs.map((x) => client.hasDocument(bankId, x.document_id)))
    const missing = docs.filter((_, n) => !there[n])
    const refused = new Set(missing.length ? await retain(missing) : [])
    return docs.map((x, n) => (there[n] ? 'exists' : refused.has(x.document_id) ? 'failed' : null))
  }
}

// --- no memory

/** Writes the files, and adds what did not come to `notes`. `written` gets an entry before a file is written and is
 * finished after it, so that after a cut this import knows its own file from one that the bot had. */
function withoutMemory(
  d: MemoryDeps,
  dir: string,
  bot: string,
  [database, entries]: Source[],
  notes: Notes,
  written: Record<string, SourceProgress>,
  save: () => void,
  stopIfCancelled: () => void
): void {
  if (database.items.length) notes.skipped.push({ name: DATABASE, reason: 'noCounterpart', count: database.items.length })
  const rest = entries.items.filter((i) => !Object.hasOwn(FILES, i.name)).length
  if (rest) notes.skipped.push({ name: 'memory/', reason: 'noCounterpart', count: rest })
  for (const b of d.banks) notes.skipped.push({ name: b.bankId, reason: 'noCounterpart' })

  const root = botDir(d.layout, bot)
  const files = (Object.keys(FILES) as (keyof typeof FILES)[]).flatMap((name) => {
    const text = readText(join(dir, name), notes.skipped, name)
    return text?.trim() ? [{ name, text }] : []
  })
  let passed = files.filter((f) => written[f.name]?.sent).length
  d.onProgress?.(passed, files.length)
  for (const { name, text } of files) {
    if (written[name]?.sent) continue
    stopIfCancelled()
    const content = fs.readFileSync(join(dir, name))
    const stat = statNoLink(root, ['memories', name])
    const own = stat !== 'missing' && stat?.isFile() ? fs.readFileSync(join(root, 'memories', name)) : null
    const isOurs = written[name] !== undefined && own !== null && own.equals(content)
    if (!isOurs && stat !== 'missing' && (own === null || own.toString('utf8').trim())) notes.skipped.push({ name, reason: own?.equals(content) ? 'exists' : 'ownKept' })
    else if (!isOurs && engineLength(text) > limitOf(root, name)) notes.skipped.push({ name, reason: 'tooBig' })
    else {
      const state = (written[name] = { sent: 0, done: 0, skipped: [] as SourceProgress['skipped'] })
      if (!isOurs) {
        save()
        const file = targetIn(root, ['memories', name], d.layout)
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, content, { mode: 0o600 })
        fs.renameSync(tmp, file)
      }
      state.sent = state.done = 1
      save()
    }
    d.onProgress?.(++passed, files.length)
  }
}

/** What the engine counts against the limit: the characters of the entries without repeats (`MemoryStore._char_count`). */
function engineLength(text: string): number {
  const entries = text.replace(/\r\n?/g, '\n').split('\n§\n').map((e) => e.trim())
  return [...[...new Set(entries.filter(Boolean))].join('\n§\n')].length
}

function limitOf(root: string, name: keyof typeof FILES): number {
  const { option, limit } = FILES[name]
  try {
    const own = parse(fs.readFileSync(join(root, 'config.yaml'), 'utf8'))?.memory?.[option]
    return typeof own === 'number' && own > 0 ? own : limit
  } catch {
    return limit
  }
}
