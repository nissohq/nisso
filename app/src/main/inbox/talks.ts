import { discussionSubject, isQuestion, type InboxItem } from '../../shared/inbox'
import { questionOf, withQuestionNote } from '../../shared/question-note'
import { SHARE_PROFILE } from '../../shared/sharing'
import { LocalizedError } from '../../shared/i18n/errors'
import { NOT_FOUND, type ChatService } from '../chat/service'
import { currentOwnerName } from '../prefs'
import type { InboxActions } from './actions'
import type { AskService } from './asks'
import { HANDOFF_MS, type DiscussionRef, type DiscussionService } from './discussions'
import type { InboxStore } from './store'

export interface TalkDeps {
  chat: Pick<ChatService, 'open' | 'submit' | 'close' | 'isRunning'>
  discussions: Pick<DiscussionService, 'saved' | 'start' | 'keep'>
  /** The conversation that gave the task. Null: none did, or the engine is too old to say. */
  conversation(board: string, taskId: string): Promise<DiscussionRef | null>
  inbox: Pick<InboxStore, 'items' | 'resolve'>
  asks: Pick<AskService, 'answer' | 'originOf' | 'newerBlock'>
  actions: Pick<InboxActions, 'answerBlocked'>
  handoffMs?: number
}

export interface Decision {
  decision: string
  taskId?: string
  board?: string
  askId?: string
}

/** Counted apart from the windows: one that closes or loads again must not close what is kept open here, nor the other way round. */
const CLIENT = 'inbox'
const NOT_OPEN = 'No question is open there. Nothing was changed.'

/**
 * The owner and a bot talk about an open question in the conversation it came from. Nothing written there decides by
 * itself: the bot writes the decision down (`record`) once it is clear.
 */
export class TalkService {
  /** Told of the conversation before a message goes into it. */
  onSend?: (storedId: string) => void
  /** The last job of each question: two messages at once must not start two conversations, nor two decisions both count. */
  private readonly jobs = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: TalkDeps) {}

  /** The conversation that the question is talked over in; null when there is none that opens. */
  async find(item: InboxItem): Promise<DiscussionRef | null> {
    const ref = await this.reach(item)
    if (ref) this.deps.chat.close(ref.storedId, CLIENT)
    return ref
  }

  say(item: InboxItem, text: string, attachments: string[] = []): Promise<DiscussionRef> {
    return this.inTurn(discussionSubject(item) ?? item.key, async () => {
      if (!text.trim() && !attachments.length) throw new LocalizedError('inbox.emptyAnswer')
      const { discussions } = this.deps
      const unwritable: string[] = []
      for (;;) {
        // Each round may take long.
        if (!this.isOpen(item)) throw new LocalizedError('inbox.itemGone')
        const seen = discussions.saved(item)?.storedId
        const ref = await this.reach(item, unwritable)
        if (!ref) {
          const made = await discussions.start(item, { text, attachments }, seen, unwritable)
          if (made) return made
        } else if (await this.send(ref, withQuestionNote(text, questionOf(item), currentOwnerName()), attachments)) {
          if (unwritable.length) discussions.keep(item, ref, unwritable)
          return ref
        } else unwritable.push(ref.storedId)
      }
    })
  }

  /** Puts a message of the app into a conversation. Settles when the engine has it; rejects when it did not get there. */
  async tell(to: DiscussionRef, text: string): Promise<void> {
    if (!(await this.opens(to)) || !(await this.send(to, text))) throw new Error('the conversation cannot be written into')
  }

  /** `profile`: the bot that says what the owner decided in its conversation. The errors are for the bot. */
  async record(profile: string, d: Decision): Promise<void> {
    const item = await this.openQuestion(profile, d)
    await this.inTurn(`record:${item.key}`, async () => {
      if (!(await this.mayRecord(profile, item))) throw new Error('This question is not yours.')
      if (!this.isOpen(item)) throw new Error(NOT_OPEN)
      const text = `${currentOwnerName()} decided in a conversation with @${profile}: ${d.decision}`
      if (!item.ask) return this.deps.actions.answerBlocked(item, text)
      await this.deps.asks.answer(item.key, text, { tell: false })
      // The worker's own question of the task, if it is still shown next to the one that a bot passed on.
      const { board, taskId } = item.ask
      const own = this.deps.inbox.items().find((i) => i.key === `kanban:${board}:${taskId}` && isQuestion(i))
      if (own && !this.isNewer(own, item)) this.deps.inbox.resolve(own.key)
    })
  }

  /** The card of the task's own block is about something that came after what `asked` asks. */
  private isNewer(own: InboxItem, { ask }: InboxItem): boolean {
    return !!ask && this.deps.asks.newerBlock(ask.askId)?.key === own.key
  }

  /** The bot that asks, or the one whose conversation it is talked over in. */
  private async mayRecord(profile: string, item: InboxItem): Promise<boolean> {
    return profile === (item.ask?.profile ?? item.who) || (await this.find(item))?.profile === profile
  }

  /** This very question, not a later one that took its key. */
  private isOpen(item: InboxItem): boolean {
    return this.deps.inbox.items().some((i) => i.key === item.key && i.at === item.at && i.ask?.askId === item.ask?.askId && isQuestion(i))
  }

  private async openQuestion(profile: string, d: Decision): Promise<InboxItem> {
    const open = this.deps.inbox.items().filter(isQuestion)
    const about = (i: InboxItem) => i.ask ?? i
    const hits = d.askId
      ? open.filter((i) => i.ask?.askId === d.askId)
      : open.filter((i) => about(i).taskId === d.taskId && (!d.board || about(i).board === d.board))
    if (!hits.length) throw new Error(NOT_OPEN)
    const boards = [...new Set(hits.map((i) => about(i).board))]
    if (boards.length > 1) throw new Error(`Task ${d.taskId} has an open question on more than one board (${boards.join(', ')}). Give the board too.`)
    const asks = hits.filter((i) => i.ask)
    const mine = asks.filter((i) => i.ask?.profile === profile)
    // By the task alone: what it waits with now, when that came after what the bots asked. It has no ask_id to be named by.
    // A bot that it is no business of means its own question.
    const now = hits.find((i) => !i.ask && asks.length && asks.every((a) => this.isNewer(i, a)))
    if (now && (!mine.length || (await this.mayRecord(profile, now)))) return now
    const [item, another] = mine.length ? mine : asks.length ? asks : hits
    if (another) throw new Error(`More than one question is open about this task. Give the ask_id of the right one instead: ${asks.map((i) => i.ask?.askId).join(', ')}.`)
    return item
  }

  /** The first conversation of the question that opens and can be written into. It is left open for CLIENT. */
  private async reach(item: InboxItem, unwritable: string[] = []): Promise<DiscussionRef | null> {
    const saved = this.deps.discussions.saved(item)
    const skip = [...unwritable, ...(saved?.instead ?? [])]
    const { taskId, board, askId } = questionOf(item)
    const places = [
      async () => (taskId && board ? this.deps.conversation(board, taskId) : null),
      async () => (askId ? this.deps.asks.originOf(askId) : null),
      async () => saved
    ]
    for (const place of places) {
      const ref = await place()
      if (ref && !skip.includes(ref.storedId) && (await this.opens(ref))) return { storedId: ref.storedId, profile: ref.profile }
    }
    return null
  }

  /** Opens it for CLIENT. False: it is gone, or only to be read. Any other failure is not the conversation's, and is thrown. */
  private async opens({ storedId, profile }: DiscussionRef): Promise<boolean> {
    const { chat } = this.deps
    if (SHARE_PROFILE.test(profile.trim().toLowerCase())) return false
    try {
      const { readOnly } = await chat.open(storedId, profile, CLIENT)
      if (readOnly === false) return true
    } catch (e) {
      if (e instanceof Error && e.message === NOT_FOUND) return false
      throw e
    }
    chat.close(storedId, CLIENT)
    return false
  }

  /** Into a conversation that `opens`, as a turn of its own. False: another process has it, so it cannot be written from here. */
  private async send({ storedId }: DiscussionRef, text: string, attachments: string[] = []): Promise<boolean> {
    const { chat } = this.deps
    let isIn = false
    try {
      this.onSend?.(storedId)
      isIn = (await chat.submit(storedId, text, attachments, { queued: true })).status !== 'readonly'
      return isIn
    } finally {
      if (isIn) this.letGo(storedId)
      else chat.close(storedId, CLIENT)
    }
  }

  /** Closes it later (see HANDOFF_MS). The message may wait for a long turn: let go of before its own, that one's approvals would be lost. */
  private letGo(storedId: string): void {
    const timer = setTimeout(() => {
      if (this.deps.chat.isRunning(storedId)) this.letGo(storedId)
      else this.deps.chat.close(storedId, CLIENT)
    }, this.deps.handoffMs ?? HANDOFF_MS)
    timer.unref?.()
  }

  private inTurn<T>(key: string, job: () => Promise<T>): Promise<T> {
    const before = this.jobs.get(key) ?? Promise.resolve()
    const mine = before.then(job, job)
    this.jobs.set(key, mine)
    const done = () => {
      if (this.jobs.get(key) === mine) this.jobs.delete(key)
    }
    mine.then(done, done)
    return mine
  }
}
