/** Sends an agent's conversations, as the helper wrote them, to the engine's import endpoint. A message arrives as it is or is
 * listed. No text, title or id ever gets into an error or the log. */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { setImmediate as breathe, setTimeout as sleep } from 'node:timers/promises'
import * as z from 'zod'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { SkipReason } from '../../shared/importer'
import { ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { readSessionList, sessionStore503 } from '../engine-api/session-store'
import { StateFile } from '../state-file'
import { hashedId, isSession, jsonOf, lineAt, lines, safeId, split, type FileLine, type Part, type Session } from './conversation-file'
import { logFailure, WriterStopped, type WriterReport, type WriterWarning } from './stage'

export interface ConversationDeps {
  http: Pick<EngineHttp, 'get' | 'send'>
  /** Ids of the conversations that were deleted in Nisso (`ImportHelper.retired`). */
  retired: ReadonlySet<string>
  /** How many of the file are through, those that did not come too. */
  onProgress(done: number): void
  cancelled(): boolean
  /** Bytes free on the disk of the engine's home. A full disk looks like bad conversations: short ones may still be taken. */
  freeSpace?(): Promise<number>
  /** Reads `retired` anew, for one that the engine refuses: it may have been deleted since. */
  retiredNow?(): Promise<ReadonlySet<string>>
  /** For tests. */
  wait?(ms: number): Promise<unknown>
}

const MB = 1024 * 1024
/** One request. The engine takes up to 25 MB, but is then busy for a quarter of a minute. */
const BATCH = { sessions: 500, messages: 50_000, bytes: 8 * MB }
const TIMEOUT_MS = 120_000
/** In characters. The engine's own limit (`MAX_TITLE_LENGTH`); its import does not check it. */
const TITLE_MAX = 100
const NAME_MAX = 80
/** Between the first tries of one that is refused without a reason, and before the last one. */
const WAITS_MS = [500, 2500]
const LAST_WAIT_MS = 5000
/** With less free space than this the engine's disk counts as full. */
export const SPACE_MIN = 200 * MB
/** So many refused one after the other, with none imported in between, look like the engine's fault. */
const REFUSED_IN_A_ROW = 10
/** After so many calls without a single import, the next one goes through the whole file all the same. */
const EMPTY_CALLS = 2
/** An id that a part of another conversation can have too. */
const PART_ID = /-p\d+$/
/** Stands in the report for conversations that are only counted. */
const ALL = 'conversations'

/** A line of the file, without its content: one that is sent again is read again. */
interface Conversation {
  /** Where its line starts: what it is known by in Progress. */
  start: number
  id: string
  name: string
  /** As it is in the source, and as it is sent. */
  title: string | null
  sentTitle: string | null
  unmapped: number
  /** Messages that are too big. */
  dropped: number
  /** How many of its earlier parts the bot has. */
  arrived: number
  /** It is known whether the bot has it. */
  looked: boolean
  /** Refused without a reason, so it is sent again later. */
  refused: boolean
  /** That was done once, after the next import. */
  retried: boolean
  settled: boolean
}
/** A conversation, or a part of one, as it is sent. */
interface Unit extends Part {
  of: Conversation
  /** Not one of the earlier parts. */
  last: boolean
}

/** How far the file got, next to it, so that a later call goes on from there. */
const Progress = z.object({
  bot: z.string(),
  /** Which file this is about: a new export has another. */
  file: z.string(),
  /** Every line before this byte is settled, and so are those that start at `settled`. */
  offset: z.number(),
  settled: z.array(z.number()),
  /** Lines that were on their way: one that the bot has now came from here. */
  sending: z.array(z.number()),
  /** By where the line starts: how often it was sent and no answer came. After the first time it is sent alone, and after the
   * second not again: it may be what brings the engine down. */
  unanswered: z.record(z.string(), z.number()),
  passed: z.number(),
  done: z.number(),
  unmapped: z.number(),
  detached: z.number(),
  partial: z.array(z.object({ name: z.string(), count: z.number() })),
  /** Ids of the source that a part has here: those conversations have another, see `hashedId`. */
  renamed: z.array(z.string()),
  /** How many calls in a row ended with refusals and without any import. */
  emptyCalls: z.number(),
  skipped: z.array(z.object({ name: z.string(), reason: z.string(), count: z.number().optional() }))
})

/**
 * Sends the conversations of `file` (`sessions` in nisso_import.py) to `bot`, in batches. One that the bot has is not sent
 * again, so nothing comes twice. What may change: a title that is in use gets a number, an id that the app could not open
 * becomes `import-<hash>`, and one over the engine's limits becomes linked parts: `<id>-p1`, `<id>-p2`…, and the last one with
 * the id and the title, which the engine shows as one conversation.
 *
 * In the report a name is a title, shortened, or the id of one without; `conversations` stands for all that are only counted:
 * `exists`, `duplicate` (the file has the id twice), `unreadable`, and the warning `noCounterpart`. `tooBig` with a count:
 * the conversation came, without so many messages; without a count it did not come at all. `failed`: the engine refused it.
 * Warnings: `partial`, with `failed`: so many of its earlier parts came, as an untitled conversation, and nothing after them;
 * `detached`: so many came without their link to the conversation they were started from, which is not there.
 *
 * The engine often refuses without a reason, and then it can be the conversation or the engine. Nothing is decided at once:
 * such a conversation is sent again after the next import, and at the end of the file for as long as that brings any. It is
 * `failed` when it is refused there too and another one was imported in the same call. When none was, or when too many in a
 * row are refused, the writing stops and all of them stay open for the next call. The third such call goes to the end, and
 * what it cannot bring is `failed`. `failed` is not for ever: a new import that the user starts exports the conversations
 * anew and tries them again.
 *
 * One that was sent alone and got no answer, after a batch with it got none, is `failed`: it may bring the engine down.
 *
 * Fails with a WriterStopped: `importer.cancelled`; `importer.diskFull` when `freeSpace` gives less than 200 MB after a
 * refusal, so calling again helps only once there is more; or `importer.conversationsFailed` when the engine does not answer
 * or takes nothing more. `file` must lie in the stage, since the progress is kept next to it.
 */
export async function writeConversations(d: ConversationDeps, file: string, bot: string): Promise<WriterReport> {
  const writing = new Writing(d, file, bot)
  try {
    await writing.all()
    return writing.report()
  } catch (e) {
    writing.saveQuietly()
    // Also when the cancelling itself made a step fail.
    const code = decodeError(e)?.code
    if (code === 'importer.cancelled' || d.cancelled()) throw new WriterStopped('importer.cancelled', writing.report())
    logFailure('conversations could not be written', e)
    throw new WriterStopped(code === 'importer.diskFull' ? code : 'importer.conversationsFailed', writing.report())
  }
}

class Writing {
  private readonly store: StateFile
  private progress: z.infer<typeof Progress>
  /** Lines after `offset` that an earlier call settled. */
  private settledBefore = new Set<number>()
  /** Lines that an earlier call was sending when it ended. */
  private readonly earlier = new Set<number>()
  private readonly inFlight = new Set<number>()
  /** Ids of the source, and those given to parts. */
  private readonly ids = new Set<string>()
  private readonly partIds = new Set<string>()
  private renamed = new Set<string>()
  /** The bot's conversations that its list shows, and the titles in use. */
  private readonly listed = new Set<string>()
  private readonly titles = new Set<string>()
  /** The bot has no conversations yet, not even hidden ones. */
  private isNew = false
  /** What was read and is not before `offset` yet, in the order of the file. */
  private open: Conversation[] = []
  private readTo = 0
  private batch: Unit[] = []
  private refused: Conversation[] = []
  private inARow = 0
  private isRetrying = false
  /** A whole conversation was imported in this call. A part says little: a full disk may still take a short one. */
  private hasImported = false
  /** See EMPTY_CALLS. */
  private goesToTheEnd = false

  constructor(
    private readonly d: ConversationDeps,
    private readonly file: string,
    private readonly bot: string
  ) {
    this.store = new StateFile(`${file}.progress.json`)
    this.progress = { bot, file: '', offset: 0, settled: [], sending: [], unanswered: {}, passed: 0, done: 0, unmapped: 0, detached: 0, partial: [], renamed: [], emptyCalls: 0, skipped: [] }
  }

  report(): WriterReport {
    const { done, unmapped, detached, partial, skipped } = this.progress
    const warnings: WriterWarning[] = [
      ...(unmapped ? [{ name: ALL, code: 'noCounterpart' as const, count: unmapped }] : []),
      ...(detached ? [{ name: ALL, code: 'detached' as const, count: detached }] : []),
      ...partial.map((p) => ({ ...p, code: 'partial' as const }))
    ]
    return { done, skipped: skipped.map((s) => ({ ...s })) as WriterReport['skipped'], ...(warnings.length ? { warnings } : {}) }
  }

  async all(): Promise<void> {
    this.stopIfCancelled()
    const { size, mtimeMs } = fs.statSync(this.file)
    const stored = Progress.safeParse(this.store.read(null))
    this.progress.file = `${size} ${mtimeMs}`
    if (stored.success && stored.data.bot === this.bot && stored.data.file === this.progress.file) this.progress = stored.data
    this.renamed = new Set(this.progress.renamed)
    this.goesToTheEnd = this.progress.emptyCalls >= EMPTY_CALLS
    for (const start of this.progress.sending) this.earlier.add(start)
    this.settledBefore = new Set(this.progress.settled)
    this.readTo = this.progress.offset
    this.d.onProgress(this.progress.passed)
    await this.readList()

    let sinceBreath = 0
    for await (const line of lines(this.file, this.progress.offset)) {
      this.stopIfCancelled()
      this.readTo = line.end
      if (this.settledBefore.has(line.start)) this.open.push({ ...blank(line.start), settled: true })
      else {
        const isAlone = line.start in this.progress.unanswered
        if (isAlone) await this.flush()
        for (const unit of await this.read(line)) await this.add(unit)
        if (isAlone) await this.flush()
      }
      // Small lines come without a wait between them.
      if ((sinceBreath += line.data.length) > MB) sinceBreath = (await breathe(), 0)
    }
    await this.flush()
    await this.last()
    this.advance()
    this.save()
    this.d.onProgress(this.progress.passed)
  }

  private stopIfCancelled(): void {
    if (this.d.cancelled()) throw new LocalizedError('importer.cancelled')
  }

  // --- reading

  /** What is to be sent of a line; empty when that is settled without. */
  private async read(line: FileLine): Promise<Unit[]> {
    const of = blank(line.start)
    this.open.push(of)
    const session = jsonOf(line.data)
    if (!isSession(session)) return this.settle(of, 'unreadable')
    of.id = safeId(session.id)
    of.unmapped = typeof session._unmapped === 'number' ? session._unmapped : 0
    // The engine takes an empty title for one like any other, which only one conversation can have.
    of.title = typeof session.title === 'string' && session.title.trim() ? session.title : null
    of.name = short(of.title ?? session.id)

    if (this.ids.has(of.id)) return this.settle(of, 'duplicate')
    this.ids.add(of.id)
    if (PART_ID.test(of.id) && (await this.isTaken(of.id, session))) {
      this.renamed.add(of.id)
      of.id = hashedId(of.id)
    }
    if (this.d.retired.has(of.id)) return this.settle(of, 'deletedHere')
    const units = await this.unitsOf(of, session)
    if (!units.length) return this.settle(of, 'tooBig')
    if (units.length > 1) {
      await this.look(of)
      if (of.settled) return []
      await this.nameParts(units)
    }
    return units
  }

  private async unitsOf(of: Conversation, { _unmapped, ...source }: Session): Promise<Unit[]> {
    const session = { ...source, id: of.id } as Session
    if (of.title === null && typeof session.title === 'string') session.title = null
    const parent = session.parent_session_id
    if (typeof parent === 'string' && parent) session.parent_session_id = this.renamed.has(safeId(parent)) ? hashedId(safeId(parent)) : safeId(parent)
    const { parts, dropped } = await split(session)
    of.dropped = dropped
    return parts.map((p, i) => ({ ...p, of, last: i === parts.length - 1 }))
  }

  /** Whether a part of another conversation has this id, now or since an earlier import. */
  private async isTaken(id: string, session: Session): Promise<boolean> {
    if (this.partIds.has(id) || (await this.has(hashedId(id)))) return true
    if (!(await this.has(id))) return false
    const there = await this.detail(id)
    return isPart(there) && typeof session.started_at === 'number' && there.started_at !== session.started_at
  }

  /** The earlier parts are `<id>-p1`…, but for an id that another conversation has. */
  private async nameParts(units: Unit[]): Promise<void> {
    for (const [i, { session }] of units.slice(0, -1).entries()) {
      const isFree = (await this.has(session.id)) ? isSamePart(await this.detail(session.id), session) : !this.ids.has(session.id) && !this.d.retired.has(session.id)
      if (!isFree) session.id = units[i + 1].session.parent_session_id = hashedId(`${session.id} part`)
      this.partIds.add(session.id)
    }
  }

  private async readList(): Promise<void> {
    for (let offset = 0, total = 1; offset < total; offset += 100) {
      this.stopIfCancelled()
      const { value, state } = await readSessionList(() => this.list(100, offset), { sessions: [], total: 0 })
      if (state === 'busy') throw new Error('busy')
      if (state === 'starting') this.isNew = true
      for (const s of value.sessions) {
        this.listed.add(s.id)
        if (s.title) this.titles.add(s.title)
      }
      total = value.total
    }
  }

  private async list(limit: number, offset: number): Promise<z.infer<typeof ListAnswer>> {
    return ListAnswer.parse(await this.d.http.get('/api/sessions', { profile: this.bot, archived: 'include', order: 'created', limit, offset }))
  }

  /** Children and hidden conversations are not in the list, so each one is asked for. */
  private async snapshot(id: string): Promise<{ exists: boolean; runtime_revision: number }> {
    try {
      return SnapshotAnswer.parse(await this.d.http.get(`${address(id)}/mutation-snapshot`, { profile: this.bot }))
    } catch (e) {
      // A new bot's database is made by the import itself.
      if (sessionStore503(e) === 'not-initialized') return { exists: false, runtime_revision: 0 }
      throw e
    }
  }

  private async has(id: string): Promise<boolean> {
    if (this.listed.has(id)) return true
    // What this call brings to a new bot needs no look, but for the parts.
    return (!this.isNew || PART_ID.test(id)) && (await this.snapshot(id)).exists
  }

  private async detail(id: string): Promise<Record<string, unknown>> {
    return await this.d.http.get(address(id), { profile: this.bot })
  }

  private async look(c: Conversation): Promise<void> {
    c.looked = true
    if (await this.has(c.id)) this.settle(c, this.earlier.has(c.start) ? null : 'exists')
  }

  // --- sending

  private async add(unit: Unit): Promise<void> {
    const all = [...this.batch, unit]
    const sum = (n: (u: Unit) => number) => all.reduce((total, u) => total + n(u), 0)
    if (all.length > BATCH.sessions || sum((u) => u.session.messages.length) > BATCH.messages || sum((u) => u.bytes + 1) > BATCH.bytes) await this.flush()
    this.batch.push(unit)
  }

  private async flush(): Promise<void> {
    const batch = this.batch
    this.batch = []
    const unknown = [...new Set(batch.map((u) => u.of))].filter((c) => !c.looked && !c.settled)
    for (let i = 0; i < unknown.length; i += 8) {
      this.stopIfCancelled()
      await Promise.all(unknown.slice(i, i + 8).map((c) => this.look(c)))
    }
    for (const { of } of batch) if (this.progress.unanswered[of.start] >= 2) this.settle(of, 'failed')
    const units = batch.filter((u) => isOpen(u.of))
    // Only now, so that one that is there already takes no number.
    for (const { of, last, session } of units) if (last && of.title !== null) session.title = of.sentTitle = this.freeTitle(of.title)
    for (const u of units) this.inFlight.add(u.of.start)
    if (units.length) this.save()
    await this.send(units)
    this.advance()
    this.save()
    this.d.onProgress(this.progress.passed)
  }

  private async send(all: Unit[]): Promise<void> {
    const units = all.filter((u) => isOpen(u.of))
    if (!units.length) return
    const refusal = await this.deliver(units)
    if (!refusal) return this.retryAfterImport()
    if (this.settleNamed(units, refusal)) return this.send(units)
    if (units.length === 1) return this.sendAlone(units[0], refusal)
    const half = units.length >> 1
    await this.send(units.slice(0, half))
    return this.send(units.slice(half))
  }

  /** After a first refusal without a reason. */
  private async sendAlone(unit: Unit, refusal: Refusal): Promise<void> {
    for (const ms of refusal.payload || this.inARow ? [] : WAITS_MS) {
      await this.wait(ms)
      const again = await this.deliver([unit])
      if (!again) return this.retryAfterImport()
      if (this.settleNamed([unit], again)) return
    }
    this.leave(unit.of)
    if (++this.inARow < REFUSED_IN_A_ROW || this.goesToTheEnd) return
    if (!this.hasImported) this.progress.emptyCalls++
    throw new Error('nothing is taken')
  }

  private leave(c: Conversation): void {
    c.refused = true
    this.refused.push(c)
  }

  /** Null: the engine took them, or has them. */
  private async deliver(units: Unit[]): Promise<Refusal | null> {
    this.stopIfCancelled()
    const answer = await this.post(units.map((u) => u.session)).catch((e) => {
      if (e instanceof NoAnswer && !this.d.cancelled()) for (const start of new Set(units.map((u) => u.of.start))) this.progress.unanswered[start] = (this.progress.unanswered[start] ?? 0) + 1
      throw e
    })
    if ('bad' in answer) {
      if (!answer.bad.length && !answer.deleted && !answer.payload) await this.checkEngine()
      return answer
    }
    const skipped = new Set(answer.skipped_ids)
    for (const { of, last, session } of units) {
      const isNew = !skipped.has(session.id)
      if (last) this.settle(of, isNew || this.earlier.has(of.start) ? null : 'exists')
      else of.arrived++
      if (!last || !isNew) continue
      this.hasImported = true
      this.inARow = this.progress.emptyCalls = 0
    }
    this.progress.detached += answer.detached
    return null
  }

  /** Whether the refusal says which it is about. */
  private settleNamed(units: Unit[], { bad, deleted }: Refusal): boolean {
    for (const { index, tooBig } of bad) this.settle(units[index].of, tooBig ? 'tooBig' : 'failed')
    if (!deleted || units.length > 1) return bad.length > 0
    this.settle(units[0].of, 'deletedHere')
    return true
  }

  /** An engine that is on its way out, or has no space left, refuses everything. This fails then, and the rest is for a later
   * call. */
  private async checkEngine(): Promise<void> {
    const free = await this.d.freeSpace?.().catch(() => undefined)
    if (free !== undefined && free < SPACE_MIN) throw new LocalizedError('importer.diskFull')
    await this.list(1, 0).catch((e) => {
      if (sessionStore503(e) !== 'not-initialized') throw e
    })
  }

  // --- the refused ones

  /** Whether a refusal counts against the conversation: the engine does import others, or there is no more waiting for that. */
  private isItsFault(): boolean {
    return this.hasImported || this.goesToTheEnd
  }

  private async retryAfterImport(): Promise<void> {
    if (this.isRetrying || this.inARow) return
    this.isRetrying = true
    const all = this.refused
    this.refused = all.filter((c) => c.retried)
    for (const c of all) {
      if (c.retried) continue
      c.retried = true
      await this.retry(c)
    }
    this.isRetrying = false
  }

  private async retry(c: Conversation): Promise<void> {
    const units = await this.unitsOf(c, jsonOf((await lineAt(this.file, c.start)).data) as Session)
    const tip = units[units.length - 1].session
    if (units.length > 1) await this.nameParts(units)
    // It has none yet when an earlier part was refused in a batch without the last one.
    if (c.title !== null) tip.title = c.sentTitle ??= this.freeTitle(c.title)
    c.arrived = 0
    for (const unit of units) {
      let refusal = await this.deliver([unit])
      // The title can be one of a conversation that the list does not show. An engine that comes back just now makes this
      // number one without need.
      if (unit.last && c.title !== null && this.isItsFault()) {
        for (const title of [() => this.freeTitle(c.title!), () => withSuffix(c.title!, ` (${c.id.slice(-12)})`)]) {
          if (!refusal || refusal.payload || this.settleNamed([unit], refusal)) break
          tip.title = title()
          refusal = await this.deliver([unit])
        }
      }
      if (c.settled || (refusal && this.settleNamed([unit], refusal))) return
      if (refusal) return this.leave(c)
    }
  }

  private async last(): Promise<void> {
    if (!this.refused.length) return
    await this.wait(LAST_WAIT_MS)
    this.isRetrying = true
    // As long as that brings some: the engine may have come back in the middle, after it refused the first ones again.
    for (let before = Infinity; this.refused.length && this.refused.length < before; ) {
      before = this.refused.length
      for (const c of this.refused.splice(0)) await this.retry(c)
    }
    if (!this.refused.length) return
    if (!this.isItsFault()) {
      this.progress.emptyCalls++
      throw new Error('nothing is taken')
    }
    const retired = await this.d.retiredNow?.().catch((e) => void logFailure('the deleted conversations could not be read again', e))
    for (const c of this.refused) this.settle(c, retired?.has(c.id) ? 'deletedHere' : 'failed')
  }

  private async wait(ms: number): Promise<void> {
    await (this.d.wait ?? sleep)(ms)
  }

  /** Throws for what neither a smaller batch nor another conversation would help with. */
  private async post(sessions: Session[]): Promise<Refusal | z.infer<typeof ImportAnswer>> {
    for (let attempt = 1; ; attempt++) {
      const { runtime_revision } = await this.snapshot(sessions[0].id)
      try {
        const body = { sessions, profile: this.bot, request_id: randomUUID(), expected_revision: runtime_revision }
        return ImportAnswer.parse(await this.d.http.send('POST', '/api/sessions/import', body, undefined, TIMEOUT_MS))
      } catch (e) {
        if (e instanceof ServerUnreachableError) throw new NoAnswer()
        if (!(e instanceof EngineHttpError)) throw e
        const detail = (jsonOf(e.body) as { detail?: unknown } | null)?.detail
        if (e.status === 409 && detail === 'revision_conflict' && attempt < 5) continue
        const refusal = refusalOf(e.status, detail, sessions.length)
        if (!refusal) throw e
        return refusal
      }
    }
  }

  private freeTitle(title: string): string {
    let free = title
    for (let n = 2; this.titles.has(free); n++) free = withSuffix(title, ` (${n})`)
    this.titles.add(free)
    return free
  }

  // --- what came of it

  /** `reason` null: it is there now because of this. Returns nothing to send. */
  private settle(c: Conversation, reason: SkipReason | null): Unit[] {
    if (c.settled) return []
    const { progress } = this
    c.settled = true
    this.earlier.delete(c.start)
    this.inFlight.delete(c.start)
    delete progress.unanswered[c.start]
    progress.passed++
    if (reason !== null && c.arrived) progress.partial.push({ name: c.name, count: c.arrived })
    if (reason === null) {
      progress.done++
      progress.unmapped += c.unmapped
      if (c.dropped) progress.skipped.push({ name: c.name, reason: 'tooBig', count: c.dropped })
    } else if (reason === 'exists' || reason === 'duplicate' || reason === 'unreadable') {
      const there = progress.skipped.find((s) => s.name === ALL && s.reason === reason)
      if (there) there.count = (there.count ?? 0) + 1
      else progress.skipped.push({ name: ALL, reason, count: 1 })
    } else progress.skipped.push({ name: c.name, reason })
    return []
  }

  private advance(): void {
    const first = this.open.findIndex((c) => !c.settled)
    this.open = first < 0 ? [] : this.open.slice(first)
  }

  private save(): void {
    const { progress } = this
    progress.offset = this.open[0]?.start ?? this.readTo
    const unread = [...this.settledBefore].filter((start) => start >= this.readTo)
    progress.settled = [...this.open.filter((c) => c.settled).map((c) => c.start), ...unread]
    progress.sending = [...new Set([...this.earlier, ...this.inFlight])]
    progress.renamed = [...this.renamed]
    this.store.write(progress, 0o600)
  }

  /** After a failure, which this must not hide. Before the file was found there is nothing to keep. */
  saveQuietly(): void {
    if (!this.progress.file) return
    try {
      this.advance()
      this.save()
    } catch (e) {
      logFailure('the progress of the conversations could not be kept', e)
    }
  }
}

/** The engine was there right before, but conversations that were sent got no answer. */
class NoAnswer extends ServerUnreachableError {}

const isOpen = (c: Conversation): boolean => !c.settled && !c.refused
const address = (id: string): string => `/api/sessions/${encodeURIComponent(id)}`
const blank = (start: number): Conversation => ({
  ...{ start, id: '', name: ALL, title: null, sentTitle: null, unmapped: 0, dropped: 0, arrived: 0 },
  ...{ looked: false, refused: false, retried: false, settled: false }
})

const isPart = (there: Record<string, unknown>): boolean => there.end_reason === 'compression' && !there.title
/** Whether it is this part, from an earlier call. */
const isSamePart = (there: Record<string, unknown>, part: Session): boolean =>
  isPart(there) && ['started_at', 'ended_at'].every((name) => typeof part[name] !== 'number' || there[name] === part[name])

// --- what the engine answers

const ListAnswer = z.object({ sessions: z.array(z.object({ id: z.string(), title: z.string().nullish() })), total: z.number() })
const SnapshotAnswer = z.object({ exists: z.boolean(), runtime_revision: z.number() })
const ImportAnswer = z.object({ ok: z.literal(true), skipped_ids: z.array(z.string()), detached: z.number() })
const BadEntries = z.object({ errors: z.array(z.object({ index: z.number().int().nonnegative(), error: z.string() })).min(1) })

interface Refusal {
  /** The entries that the engine names; without any, a smaller batch has to show which it was. */
  bad: { index: number; tooBig: boolean }[]
  deleted: boolean
  /** It is about what was sent, not about the state of the engine. */
  payload: boolean
}

/** Null: not about the conversations, as when another process has the storage. */
function refusalOf(status: number, detail: unknown, sent: number): Refusal | null {
  const none: Refusal = { bad: [], deleted: false, payload: false }
  if (status === 400 || status === 413) {
    const named = BadEntries.safeParse(detail)
    const bad = named.success ? named.data.errors.filter((e) => e.index < sent) : []
    return { ...none, payload: true, bad: bad.map(({ index, error }) => ({ index, tooBig: /import (size )?limit/.test(error) })) }
  }
  // A title in use and, in some versions, a deleted id look the same as a real fault of the storage.
  if (status === 500 || (status === 503 && detail === 'storage_unavailable')) return none
  if (status === 409 && detail === 'admission_conflict') return { ...none, deleted: true }
  return null
}

// --- one conversation

const short = (text: string): string => {
  const chars = [...text.trim().slice(0, 4 * NAME_MAX)]
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX).join('')}…` : chars.join('')
}

const withSuffix = (title: string, suffix: string): string => [...title].slice(0, TITLE_MAX - suffix.length).join('') + suffix
