import { actionsForItem, BUTTON_REPLY, canCloseWithoutAnswer, isQuestion, questionId, type InboxItem } from '../../shared/inbox'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import type { InboxStore } from './store'
import { LocalizedError } from '../../shared/i18n/errors'
import { currentOwnerName } from '../prefs'
import { withReplyLanguage } from '../reply-language'
import { IDENTITY } from '../../shared/identity'
import { APP_NAMES } from '../../shared/coexist'
import { SHARE_PROFILE } from '../../shared/sharing'
import { cronMoveHere, cronRunHere } from '../../core/sync/guard'

type Http = Pick<EngineHttp, 'send'>
type Store = Pick<InboxStore, 'items' | 'resolve' | 'dismiss' | 'markSelfActed' | 'clearSelfActed' | 'markAnswered' | 'close' | 'snooze'>
type Chat = { respond(requestId: string, result: object): void | Promise<void> }

/** The task no longer exists on the server. */
class Gone extends Error {}

function readable(e: unknown): Error {
  if (e instanceof EngineHttpError) {
    let detail = ''
    try {
      const d = (JSON.parse(e.body) as { detail?: unknown }).detail
      if (d !== undefined) detail = typeof d === 'string' ? d : JSON.stringify(d)
    } catch {
      detail = e.body.slice(0, 200)
    }
    return (detail ? new LocalizedError('inbox.engineHttpDetail', { status: e.status, detail }) : new LocalizedError('inbox.engineHttp', { status: e.status }))
  }
  return e instanceof Error ? e : new Error(String(e))
}

export class InboxActions {
  /** Sent to the bot when the owner closes a question without an answer (kanban comment, clarify answer, ask relay). */
  static get NO_ANSWER_TEXT(): string {
    return withReplyLanguage(`${currentOwnerName()} closed the question without an answer. Decide as you best see fit and continue.`)
  }

  /** Closes an `ask` question without an answer; plan 18c sets it. Unset: not supported. */
  onAskClose?: (item: InboxItem) => Promise<void>

  /** Rejects the proposal of a `project` item. Unset: not supported. */
  onProjectReject?: (proposal: string) => Promise<unknown>

  constructor(
    private readonly http: Http,
    private readonly store: Store,
    private readonly chat?: Chat
  ) {}

  private target(item: InboxItem): { path: string; query: { board?: string } } {
    if (!item.taskId) throw new LocalizedError('inbox.noTask')
    return { path: `/api/plugins/kanban/tasks/${encodeURIComponent(item.taskId)}`, query: { board: item.board } }
  }

  private async call(method: 'POST' | 'PATCH', path: string, body: unknown, query: { board?: string }): Promise<void> {
    try {
      await this.http.send(method, path, body, query)
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 404) throw new Gone()
      throw readable(e)
    }
  }

  /** Runs the API calls; a 404 (task gone) resolves the item instead of failing. */
  private async act(item: InboxItem, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
    } catch (e) {
      this.store.clearSelfActed(item.key)
      if (!(e instanceof Gone)) throw e
      this.store.resolve(item.key)
      return
    }
    this.store.close(item.key, 'answered')
  }

  private answered(item: InboxItem, text: string): void {
    // A stuck item's answer is stored under the task's kanban key, where withReply looks for it.
    this.store.markAnswered(item.kind === 'stuck' ? `kanban:${item.board}:${item.taskId}` : item.key, text || BUTTON_REPLY)
  }

  async approve(item: InboxItem, note?: string): Promise<void> {
    if (item.kind !== 'approval') throw new LocalizedError('inbox.approveOnly')
    const { path, query } = this.target(item)
    const text = note?.trim()
    await this.act(item, async () => {
      if (text) await this.call('POST', `${path}/comments`, { body: withReplyLanguage(text), author: APP_NAMES.commentAuthor }, query)
      // Marked before the PATCH: the `completed` echo can arrive on the feed before the response.
      this.store.markSelfActed(item.key)
      await this.call('PATCH', path, { status: 'done', summary: `Approved in ${IDENTITY.productName}` }, query)
      if (text) this.answered(item, text)
    })
  }

  async requestChanges(item: InboxItem, text: string): Promise<void> {
    if (!['approval', 'blocked', 'failed', 'stuck'].includes(item.kind)) throw new LocalizedError('inbox.noFixRequest')
    const body = text.trim()
    if (!body) throw new LocalizedError('inbox.emptyFix')
    const { path, query } = this.target(item)
    await this.act(item, async () => {
      await this.call('POST', `${path}/comments`, { body: withReplyLanguage(body), author: APP_NAMES.commentAuthor }, query)
      // Only approvals echo review_reopened; for blocked/failed, PATCH ready emits `unblocked`, and a stale
      // mark would swallow the task's genuine `completed` later.
      if (item.kind === 'approval') this.store.markSelfActed(item.key)
      await this.call('PATCH', path, { status: 'ready' }, query)
      this.answered(item, body)
    })
  }

  /** Sends the task back to `blocked` with a fixed reason; the optional note goes in as a comment first. */
  async reject(item: InboxItem, note: string): Promise<void> {
    if (item.kind === 'project') {
      if (!item.proposal || !this.onProjectReject) throw new LocalizedError('inbox.unsupported')
      // The proposals close the item themselves.
      await this.onProjectReject(item.proposal)
      return
    }
    if (item.kind !== 'approval' && item.kind !== 'blocked') throw new LocalizedError('inbox.cannotReject')
    const { path, query } = this.target(item)
    const text = note.trim()
    await this.act(item, async () => {
      if (text) await this.call('POST', `${path}/comments`, { body: withReplyLanguage(text), author: APP_NAMES.commentAuthor }, query)
      // Marked before the PATCH: the `blocked` echo must not bring the item straight back.
      this.store.markSelfActed(item.key)
      await this.call('PATCH', path, { status: 'blocked', block_reason: text ? `Rejected in ${IDENTITY.productName}: ${text}` : `Rejected in ${IDENTITY.productName}` }, query)
      this.answered(item, text)
    })
  }

  /** Comments (e.g. "Key added: …"), then sends a blocked task back to `ready`. */
  async unblock(item: InboxItem, comment: string): Promise<void> {
    const { path, query } = this.target(item)
    const text = comment.trim()
    await this.act(item, async () => {
      if (text) await this.call('POST', `${path}/comments`, { body: withReplyLanguage(text), author: APP_NAMES.commentAuthor }, query)
      await this.call('PATCH', path, { status: 'ready' }, query)
      this.answered(item, text)
    })
  }

  /** Comment, then ready; the answer shows under "Done today". */
  async answerBlocked(item: InboxItem, text: string): Promise<void> {
    if (item.kind !== 'blocked') throw new LocalizedError('inbox.blockedOnly')
    const body = text.trim()
    if (!body) throw new LocalizedError('inbox.emptyAnswer')
    const { path, query } = this.target(item)
    await this.act(item, async () => {
      await this.call('POST', `${path}/comments`, { body: withReplyLanguage(body), author: APP_NAMES.commentAuthor }, query)
      await this.call('PATCH', path, { status: 'ready' }, query)
      this.answered(item, body)
    })
  }

  /** Answers the question with the fixed "no answer" text (or deny / empty clarify) and closes the item. Returns false when the task no longer exists (item just dropped). */
  async closeWithoutAnswer(item: InboxItem): Promise<boolean> {
    if (!canCloseWithoutAnswer(item)) throw new LocalizedError('inbox.cannotClose')
    if (item.kind === 'blocked') {
      const { path, query } = this.target(item)
      try {
        await this.call('POST', `${path}/comments`, { body: InboxActions.NO_ANSWER_TEXT, author: APP_NAMES.commentAuthor }, query)
        await this.call('PATCH', path, { status: 'ready' }, query)
      } catch (e) {
        if (!(e instanceof Gone)) throw e
        this.store.resolve(item.key)
        return false
      }
    } else if (item.kind === 'chat-approval') {
      if (!this.chat || !item.requestId) throw new LocalizedError('inbox.chatUnavailable')
      // Same shape ClarifyCard sends for an answered question; {} only when the request carries no questions.
      const qs = item.request?.questions ?? []
      if (item.request?.method !== 'clarify') await this.chat.respond(item.requestId, { choice: 'deny' })
      else if (qs.length === 0) await this.chat.respond(item.requestId, {})
      else await this.chat.respond(item.requestId, { answers: Object.fromEntries(qs.map((q) => [q.id, InboxActions.NO_ANSWER_TEXT])), outcome: 'submitted' })
    } else if (item.kind === 'ask') {
      if (!this.onAskClose) throw new LocalizedError('inbox.unsupported')
      await this.onAskClose(item)
    }
    // Another question may have come under this key while the bot was told.
    const now = isQuestion(item) ? this.store.items().find((i) => i.key === item.key) : undefined
    if (!now || questionId(now) === questionId(item)) this.store.close(item.key, 'no-answer')
    return true
  }

  snooze(item: InboxItem, until: number | 'activity'): void {
    this.store.snooze(item.key, until)
  }

  /** A running task's claim is reclaimed; any other stuck task goes back to `ready`. */
  async restartStuck(item: InboxItem): Promise<void> {
    if (item.kind !== 'stuck') throw new LocalizedError('inbox.notStuck')
    const { path, query } = this.target(item)
    try {
      if (item.stuck?.status === 'running') {
        await this.call('POST', `${path}/reclaim`, { reason: `${IDENTITY.productName}: releasing a stuck run` }, query)
      } else {
        await this.call('PATCH', path, { status: 'ready' }, query)
      }
    } catch (e) {
      if (!(e instanceof Gone)) throw e
      this.store.resolve(item.key)
      return
    }
    this.store.close(item.key, 'answered')
  }

  /** Archives the task; if the server refuses (4xx other than 404) it is parked as blocked instead. */
  async releaseStuck(item: InboxItem): Promise<void> {
    if (item.kind !== 'stuck') throw new LocalizedError('inbox.notStuck')
    const { path, query } = this.target(item)
    try {
      try {
        await this.http.send('PATCH', path, { status: 'archived' }, query)
      } catch (e) {
        if (e instanceof EngineHttpError && [400, 409, 422].includes(e.status)) {
          // Marked before the PATCH (like reject): the `blocked` echo must not become a new to-do.
          const taskKey = `kanban:${item.board}:${item.taskId}`
          this.store.markSelfActed(taskKey)
          try {
            await this.http.send('PATCH', path, { status: 'blocked', block_reason: `Released by ${currentOwnerName()}` }, query)
          } catch (e2) {
            this.store.clearSelfActed(taskKey)
            throw e2
          }
        } else throw e
      }
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 404) {
        this.store.resolve(item.key)
        return
      }
      throw readable(e)
    }
    this.store.close(item.key, 'released')
  }

  /** The job of a missed-run item; a share's job is nobody's to run or move here. */
  private missedJob(item: InboxItem): { profile: string; uid: string } {
    const m = item.kind === 'cronMissed' ? item.cronMissed : undefined
    if (!m) throw new LocalizedError('inbox.unsupported')
    if (SHARE_PROFILE.test(m.profile.trim().toLowerCase())) throw new LocalizedError('inbox.unsupported')
    return m
  }

  /** A missed run (spec 2026-12-18 decision 3): run once on this machine; the job stays on its home. */
  async runHere(item: InboxItem): Promise<void> {
    const { profile, uid } = this.missedJob(item)
    await cronRunHere(profile, uid)
    this.store.close(item.key, 'answered')
  }

  /** A missed run: the job moves to this machine (it runs here from now on). */
  async moveHere(item: InboxItem): Promise<void> {
    const { profile, uid } = this.missedJob(item)
    await cronMoveHere(profile, uid)
    this.store.close(item.key, 'answered')
  }

  markRead(item: InboxItem): void {
    if (!actionsForItem(item).includes('read')) throw new LocalizedError('inbox.cannotHide')
    this.store.dismiss(item.key)
  }
}
