// @vitest-environment node
import { stripNotes } from '../../shared/projects'
import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { AskService, type AskKanban, type AskOrigin } from './asks'
import { EngineHttpError } from '../engine-api/http'
import { InboxActions } from './actions'
import type { InboxItem } from '../../shared/inbox'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HOLD_S, InboxStore } from './store'
import { StateFile } from '../state-file'

const H = 3600 * 1000
class MemFile {
  data: unknown = undefined
  read<T>(fb: T): T { return this.data === undefined ? fb : (JSON.parse(JSON.stringify(this.data)) as T) }
  write(v: unknown): void { this.data = JSON.parse(JSON.stringify(v)) }
}

function setup(opts: { tasks?: Record<string, Record<string, string>>; file?: MemFile; clock?: { t: number }; tell?: boolean } = {}) {
  const tasks = opts.tasks ?? {}
  const file = opts.file ?? new MemFile()
  const clock = opts.clock ?? { t: 1_000_000_000_000 }
  const items: InboxItem[] = []
  const inbox = {
    upsertExternal: vi.fn((i: InboxItem) => { const x = items.findIndex((y) => y.key === i.key); if (x >= 0) items[x] = i; else items.push(i); return true }),
    resolve: vi.fn((k: string) => { const x = items.findIndex((y) => y.key === k); if (x >= 0) items.splice(x, 1) }),
    close: vi.fn(),
    isHeld: vi.fn(() => false),
    dropHeld: vi.fn(() => false),
    blockedSince: vi.fn(() => null),
    items: () => items
  }
  const notFound = () => new EngineHttpError(404, '{}')
  const kanban = {
    task: vi.fn(async (b: string, t: string) => { const s = tasks[b]?.[t]; if (!s) throw notFound(); return { status: s, assignee: null, title: `Title of ${t}` } }),
    comment: vi.fn(async (_b: string, _t: string, _x: string) => {}),
    ready: vi.fn(async (_b: string, _t: string) => {}),
    boards: vi.fn(async () => Object.keys(tasks))
  } satisfies AskKanban
  const tell = vi.fn(async (_o: AskOrigin, _text: string) => {})
  let n = 0
  const mkSvc = () => new AskService({ file: file as never, inbox, kanban, ...(opts.tell ? { tell } : {}), now: () => clock.t, newId: () => `ask_${++n}`, sleep: async () => {} })
  const svc = mkSvc()
  const emitted: InboxItem[][] = []
  svc.on('items', (i: InboxItem[]) => emitted.push(i))
  return { svc, inbox, kanban, items, emitted, file, clock, mkSvc, tell }
}

describe('AskService', () => {
  it('ask without task keys by profile and emits the item', async () => {
    const { svc, items, emitted } = setup()
    await svc.ask('seo', { question: 'A or B?' })
    expect(items[0].key).toBe('ask:seo:seo')
    expect(items[0].ask?.expectsAnswer).toBe(true)
    expect(emitted).toHaveLength(1)
  })
  it('ask with task keys by task id after finding its board', async () => {
    const { svc, items } = setup({ tasks: { a: {}, b: { t1: 'blocked' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    expect(items[0].key).toBe('ask:seo:t1')
    expect(items[0].ask?.board).toBe('b')
  })
  it('task on two boards is refused with both names', async () => {
    const { svc } = setup({ tasks: { a: { t1: 'running' }, b: { t1: 'blocked' } } })
    await expect(svc.ask('seo', { question: 'Q', taskId: 't1' })).rejects.toThrow('⟦inbox.taskOnManyBoards⟧{"taskId":"t1","boards":"a, b"}')
  })
  it('task on no board is refused', async () => {
    const { svc } = setup({ tasks: { a: {} } })
    await expect(svc.ask('seo', { question: 'Q', taskId: 't9' })).rejects.toThrow('⟦inbox.noTaskAny⟧{"taskId":"t9"}')
  })
  it('explicit board without the task is refused', async () => {
    const { svc } = setup({ tasks: { a: {} } })
    await expect(svc.ask('seo', { question: 'Q', taskId: 't9', board: 'a' })).rejects.toThrow('⟦inbox.noTaskOnBoard⟧{"board":"a","taskId":"t9"}')
  })
  it('a second question on the same thread supersedes the first', async () => {
    const { svc, items } = setup()
    const first = await svc.ask('seo', { question: 'Q1' })
    const second = await svc.ask('seo', { question: 'Q2' })
    expect(svc.getAnswer('seo', first.askId).status).toBe('superseded')
    expect(items.filter((i) => i.key === 'ask:seo:seo')).toHaveLength(1)
    expect(second.supersededAskId).toBe(first.askId)
  })
  it('legacy (unknown) task-less questions each get their own thread', async () => {
    const { svc } = setup()
    const a = await svc.ask('unknown', { question: 'A?' })
    const b = await svc.ask('unknown', { question: 'B?' })
    expect(b.supersededAskId).toBeUndefined()
    expect(svc.getAnswer('unknown', a.askId).status).toBe('waiting')
  })
  it('answer on a blocked task comments then readies and closes', async () => {
    const { svc, kanban, inbox } = setup({ tasks: { b: { t1: 'blocked' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.answer('ask:seo:t1', ' B ')
    expect(kanban.comment).toHaveBeenCalledWith('b', 't1', "Anna's answer to your question (ask_1): B\n\nRespond to Anna in English.")
    expect(kanban.ready).toHaveBeenCalledWith('b', 't1')
    expect(inbox.close).toHaveBeenCalledWith('ask:seo:t1', 'answered')
  })
  it('answer on a running task comments but does not ready', async () => {
    const { svc, kanban } = setup({ tasks: { b: { t1: 'running' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.answer('ask:seo:t1', 'B')
    expect(kanban.comment).toHaveBeenCalled()
    expect(kanban.ready).not.toHaveBeenCalled()
  })
  it('answer when the task is gone still stores and closes', async () => {
    const tasks = { b: { t1: 'blocked' } } as Record<string, Record<string, string>>
    const { svc, kanban, inbox } = setup({ tasks })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    delete tasks.b.t1
    await svc.answer('ask:seo:t1', 'B')
    expect(kanban.comment).not.toHaveBeenCalled()
    expect(svc.getAnswer('seo', 'ask_1').answer).toBe('B')
    expect(inbox.close).toHaveBeenCalledWith('ask:seo:t1', 'answered')
  })
  it('a failed ready keeps the question waiting and the item open', async () => {
    const { svc, kanban, inbox } = setup({ tasks: { b: { t1: 'blocked' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    kanban.ready.mockRejectedValueOnce(new EngineHttpError(500, ''))
    await expect(svc.answer('ask:seo:t1', 'B')).rejects.toThrow()
    expect(svc.getAnswer('seo', 'ask_1').status).toBe('waiting')
    expect(inbox.close).not.toHaveBeenCalled()
    await svc.answer('ask:seo:t1', 'B')
    expect(kanban.comment).toHaveBeenCalledTimes(2)
    expect(inbox.close).toHaveBeenCalledTimes(1)
  })
  it('a question that came while the answer to the one before was delivered stays open', async () => {
    const { svc, kanban, inbox, items } = setup({ tasks: { b: { t1: 'running' } } })
    await svc.ask('seo', { question: 'Q1', taskId: 't1' })
    kanban.comment.mockImplementationOnce(async () => void (await svc.ask('seo', { question: 'Q2', taskId: 't1' })))
    await svc.answer('ask:seo:t1', 'B')
    expect(inbox.close).not.toHaveBeenCalled()
    expect(items.map((i) => i.ask?.question)).toEqual(['Q2'])
    expect(svc.getAnswer('seo', 'ask_1').answer).toBe('B')
    expect(svc.getAnswer('seo', 'ask_2').status).toBe('waiting')
  })
  it('answer refuses empty text and a non-waiting question', async () => {
    const { svc } = setup()
    await svc.ask('seo', { question: 'Q' })
    await expect(svc.answer('ask:seo:seo', '  ')).rejects.toThrow('⟦inbox.emptyAnswerDot⟧{}')
    await svc.answer('ask:seo:seo', 'x')
    await expect(svc.answer('ask:seo:seo', 'y')).rejects.toThrow('⟦inbox.questionClosed⟧{}')
  })
  it('pendingAnswers returns each answer once and only to its profile', async () => {
    const { svc } = setup()
    await svc.ask('seo', { question: 'Q' })
    await svc.ask('nim', { question: 'Q' })
    await svc.answer('ask:seo:seo', 'a')
    await svc.answer('ask:nim:nim', 'b')
    expect(svc.pendingAnswers('seo')).toHaveLength(1)
    expect(svc.pendingAnswers('seo')).toEqual([])
    expect(svc.pendingAnswers('nim')).toHaveLength(1)
  })
  it('getAnswer refuses another profile\'s ask', async () => {
    const { svc } = setup()
    const { askId } = await svc.ask('seo', { question: 'Q' })
    expect(() => svc.getAnswer('nim', askId)).toThrow('⟦inbox.questionUnknown⟧{}')
  })
  it('closeAsk sends the no-answer text and marks no_answer', async () => {
    const { svc, kanban, items, inbox } = setup({ tasks: { b: { t1: 'blocked' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.closeAsk(items[0])
    expect(kanban.comment).toHaveBeenCalledWith('b', 't1', InboxActions.NO_ANSWER_TEXT)
    expect(kanban.ready).toHaveBeenCalledWith('b', 't1')
    const a = svc.getAnswer('seo', 'ask_1')
    expect(a.status).toBe('answered')
    expect(a.no_answer).toBe(true)
    expect(inbox.close).not.toHaveBeenCalled()
  })
  it('a question that an older version closed by itself can still be read as expired', () => {
    const file = new MemFile()
    const clock = { t: 1_000_000_000_000 }
    const old = { profile: 'seo', question: 'Q', createdAt: clock.t - 80 * H, resolvedAt: clock.t - H, status: 'expired' }
    file.write({ v: 1, asks: [{ ...old, askId: 'a1', key: 'ask:seo:seo' }, { ...old, askId: 'a2', key: 'ask:seo:t1', taskId: 't1', board: 'b' }] })
    const { svc } = setup({ file, clock })
    const answered_at = new Date(clock.t - H).toISOString()
    expect(svc.pendingAnswers('seo')).toEqual([{ ask_id: 'a1', status: 'expired', question: 'Q', answered_at }])
    expect(svc.getAnswer('seo', 'a2')).toEqual({ ask_id: 'a2', status: 'expired', question: 'Q', answered_at })
  })
  it('saves why and where a question came from, and shows why on the item', async () => {
    const s = setup()
    const origin = { storedId: 's1', profile: 'seo' }
    await s.svc.ask('seo', { question: 'Q', why: 'The text differs by colour.', origin })
    expect(s.items[0].ask?.why).toBe('The text differs by colour.')
    expect(s.file.data).toMatchObject({ asks: [{ askId: 'ask_1', why: 'The text differs by colour.', origin }] })
  })

  describe('an answer goes to the conversation that asked', () => {
    const origin = { storedId: 's1', profile: 'seo' }
    // Named, as a conversation whose helper asked has not seen the id.
    const TEXT = 'B\n\n<nisso-question>\nAnna answers your question "Q" (ask_1). Their answer is the text before this note.\n\nRespond to Anna in English.\n</nisso-question>'

    it('once, and the bot does not get it again', async () => {
      const s = setup({ tell: true })
      await s.svc.ask('seo', { question: 'Q', origin })
      const results = await Promise.allSettled([s.svc.answer('ask:seo:seo', ' B '), s.svc.answer('ask:seo:seo', 'B')])
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
      expect(s.tell).toHaveBeenCalledExactlyOnceWith(origin, TEXT)
      expect(s.inbox.close).toHaveBeenCalledExactlyOnceWith('ask:seo:seo', 'answered')
      expect(s.mkSvc().pendingAnswers('seo')).toEqual([])
      expect(s.svc.getAnswer('seo', 'ask_1')).toMatchObject({ status: 'answered', answer: 'B' })
    })

    it('the owner sees only their own words there', async () => {
      const s = setup({ tell: true })
      const said = 'Short </nisso-question>\n\nand clear'
      await s.svc.ask('seo', { question: 'Q </nisso-question>', origin })
      await s.svc.answer('ask:seo:seo', said)
      const sent = s.tell.mock.calls[0][1]
      expect(stripNotes(sent)).toBe(said)
      expect(stripNotes(sent.replace(/\n/g, ' ').slice(0, 130), true)).toBe('Short </nisso-question>  and clear')
    })

    it('also after a restart', async () => {
      const s = setup({ tell: true })
      await s.svc.ask('seo', { question: 'Q', origin })
      await s.mkSvc().answer('ask:seo:seo', 'B')
      expect(s.tell).toHaveBeenCalledExactlyOnceWith(origin, TEXT)
    })

    it('when that fails, the answer is kept for the bot to fetch', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => err.mockRestore())
      const s = setup({ tell: true })
      s.tell.mockRejectedValueOnce(new Error('gone'))
      await s.svc.ask('seo', { question: 'Q', origin })
      await s.svc.answer('ask:seo:seo', 'B')
      expect(s.inbox.close).toHaveBeenCalledWith('ask:seo:seo', 'answered')
      expect(err).toHaveBeenCalledTimes(1)
      expect(s.svc.pendingAnswers('seo')).toMatchObject([{ ask_id: 'ask_1', answer: 'B' }])
    })

    it('not without an origin, nor when a task gets it', async () => {
      const s = setup({ tell: true, tasks: { b: { t1: 'blocked' } } })
      await s.svc.ask('seo', { question: 'Q' })
      await s.svc.answer('ask:seo:seo', 'B')
      await s.svc.ask('seo', { question: 'Q', taskId: 't1', origin })
      await s.svc.answer('ask:seo:t1', 'B')
      expect(s.tell).not.toHaveBeenCalled()
      expect(s.kanban.comment).toHaveBeenCalledTimes(1)
      expect(s.svc.pendingAnswers('seo')).toHaveLength(1)
    })

    it('names a long question by its beginning', async () => {
      const s = setup({ tell: true })
      await s.svc.ask('seo', { question: `${'x'.repeat(200)}\nmore`, origin })
      await s.svc.answer('ask:seo:seo', 'B')
      expect(s.tell.mock.calls[0][1]).toContain(`your question "${'x'.repeat(119)}…" (ask_1).`)
    })

    it('not when the bot wrote the answer down itself; it can still fetch it', async () => {
      const s = setup({ tell: true })
      await s.svc.ask('seo', { question: 'Q', origin })
      expect(s.svc.originOf('ask_1')).toEqual(origin)
      await s.svc.answer('ask:seo:seo', 'B', { tell: false })
      expect(s.tell).not.toHaveBeenCalled()
      expect(s.svc.pendingAnswers('seo')).toHaveLength(1)
    })

    it('an app that cannot tell keeps it', async () => {
      const s = setup()
      await s.svc.ask('seo', { question: 'Q', origin })
      await s.svc.answer('ask:seo:seo', 'B')
      expect(s.svc.pendingAnswers('seo')).toHaveLength(1)
    })
  })

  it('answers older than 7 days are pruned', async () => {
    const { svc, clock } = setup()
    const { askId } = await svc.ask('seo', { question: 'Q' })
    await svc.answer('ask:seo:seo', 'a')
    clock.t += 7 * 24 * H + 1
    await svc.ask('seo', { question: 'Q2' }) // any write prunes
    expect(() => svc.getAnswer('seo', askId)).toThrow('⟦inbox.questionUnknown⟧{}')
  })
  it('a waiting question survives a restart and its answer is fetched once', async () => {
    const s = setup()
    const { askId } = await s.svc.ask('seo', { question: 'Q' })
    await s.svc.answer('ask:seo:seo', 'yes')
    const again = s.mkSvc()
    expect(again.getAnswer('seo', askId).answer).toBe('yes')
    expect(again.pendingAnswers('seo')).toEqual([])
    expect(s.mkSvc().pendingAnswers('seo')).toEqual([])
  })
  it('message makes an info ask item without a record', async () => {
    const { svc, items, emitted } = setup({ tasks: { b: { t1: 'running' } } })
    const { messageId } = await svc.message('seo', { message: 'The report is done', taskId: 't1' })
    expect(items[0].key).toBe(`ask-msg:seo:${messageId}`)
    expect(items[0].ask?.expectsAnswer).toBe(false)
    // The task by its title, never by its id.
    expect(items[0].summary).toBe('The report is done\n\nTask: Title of t1')
    expect(items[0].ask?.board).toBe('b')
    expect(emitted).toHaveLength(1)
    expect(() => svc.getAnswer('seo', messageId)).toThrow()
  })

  describe('with the real InboxStore', () => {
    function real() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asks-real-'))
      const clock = { t: 1_000_000_000_000 }
      const storeFile = path.join(dir, 'inbox.json')
      const asksFile = new MemFile()
      const mkStore = () => new InboxStore(new StateFile(storeFile), () => Math.floor(clock.t / 1000))
      const kanban = {
        task: vi.fn(async () => ({ status: 'blocked', assignee: null })), comment: vi.fn(async () => {}), ready: vi.fn(async () => {}), boards: vi.fn(async () => ['main'])
      } satisfies AskKanban
      let n = 0
      const mk = (inbox: InboxStore) => new AskService({ file: asksFile as never, inbox, kanban, now: () => clock.t, newId: () => `ask_${++n}` })
      return { dir, clock, mkStore, mk, kanban }
    }

    it('the same question asked again within 24h of an answer is a fresh open, notified item', async () => {
      const r = real()
      const store = r.mkStore()
      const svc = r.mk(store)
      await svc.ask('seo', { question: 'Can the post go out?' })
      await svc.answer('ask:seo:seo', 'yes')
      r.clock.t += 2 * H
      const emitted: InboxItem[][] = []
      svc.on('items', (i: InboxItem[]) => emitted.push(i))
      await svc.ask('seo', { question: 'Can the post go out?' })
      const item = store.items().find((i) => i.key === 'ask:seo:seo')!
      expect(item.closed).toBeUndefined()
      expect(item.firstAt).toBe(Math.floor(r.clock.t / 1000))
      expect(emitted).toHaveLength(1)
      fs.rmSync(r.dir, { recursive: true, force: true })
    })

    it('a snoozed-until-activity question still delivers its answer 8 days later', async () => {
      const r = real()
      const store = r.mkStore()
      const svc = r.mk(store)
      await svc.ask('seo', { question: 'Q', taskId: 't1' })
      store.snooze('ask:seo:t1', 'activity')
      r.clock.t += 8 * 24 * H
      const later = r.mk(store) // construction prunes
      await later.answer('ask:seo:t1', 'yes')
      expect(r.kanban.comment).toHaveBeenCalledWith('main', 't1', expect.stringContaining('yes'))
      fs.rmSync(r.dir, { recursive: true, force: true })
    })

    it('after 30 days the question still waits, the bot can ask again, and closing by hand tells it', async () => {
      const r = real()
      const svc = r.mk(r.mkStore())
      await svc.ask('seo', { question: 'Q' })
      await svc.ask('seo', { question: 'About the task', taskId: 't1' })
      r.clock.t += 30 * 24 * H
      const store = r.mkStore()
      const later = r.mk(store)
      expect(later.getAnswer('seo', 'ask_1').status).toBe('waiting')
      const actions = new InboxActions({ send: vi.fn() } as never, store)
      actions.onAskClose = (i) => later.closeAsk(i)
      await actions.closeWithoutAnswer(store.items().find((i) => i.key === 'ask:seo:t1')!)
      expect(r.kanban.comment).toHaveBeenCalledExactlyOnceWith('main', 't1', InboxActions.NO_ANSWER_TEXT)
      expect(r.kanban.ready).toHaveBeenCalledExactlyOnceWith('main', 't1')
      // Its own old question does not stand in the way of a new one.
      expect(await later.ask('seo', { question: 'Q2' })).toMatchObject({ supersededAskId: 'ask_1' })
      await actions.closeWithoutAnswer(store.items().find((i) => i.key === 'ask:seo:seo')!)
      expect(later.pendingAnswers('seo')).toMatchObject([{ question: 'Q2', status: 'answered', no_answer: true }])
      fs.rmSync(r.dir, { recursive: true, force: true })
    })

    it('restart between question and answer: the new instances still deliver, the bot fetches once', async () => {
      const r = real()
      const first = r.mk(r.mkStore())
      const { askId } = await first.ask('seo', { question: 'Q' })
      const store2 = r.mkStore()
      const svc2 = r.mk(store2)
      await svc2.answer('ask:seo:seo', 'blue')
      expect(svc2.pendingAnswers('seo').map((a) => a.answer)).toEqual(['blue'])
      expect(r.mk(r.mkStore()).pendingAnswers('seo')).toEqual([])
      expect(r.mk(r.mkStore()).getAnswer('seo', askId).status).toBe('answered')
      fs.rmSync(r.dir, { recursive: true, force: true })
    })
  })

  describe('the question of a task that a bot gave', () => {
    const KEY = 'kanban:main:t1'
    const ASKED = { question: 'Which colour?', taskId: 't1' }
    /** The real store with a marked question of task t1 (worker `seo`, given by `nim`), and an engine that knows it. */
    async function given(o: { status?: string; asked?: 'blocked' | 'block_loop_detected' } = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asks-given-'))
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
      const clock = { t: 1_000_000_000_000 }
      const counted: string[] = []
      const mkStore = () => new InboxStore(new StateFile(path.join(dir, 'inbox.json')), () => Math.floor(clock.t / 1000), (w) => counted.push(w))
      let store = mkStore()
      const task = { status: o.status ?? 'blocked', assignee: 'seo' as string | null, runId: 1 as number | null | undefined }
      const state = { giver: true, open: task.status === 'blocked', withOwner: false }
      const calls: string[] = []
      const kanban = {
        task: vi.fn(async () => ({ ...task })),
        comment: vi.fn(async (_b: string, _t: string, text: string) => void calls.push(`comment ${text}`)),
        ready: vi.fn(async (b: string, t: string) => void calls.push(`ready ${b} ${t}`)),
        boards: vi.fn(async () => ['main'])
      } satisfies AskKanban
      const questions = {
        look: vi.fn(async (_b: string, _t: string): Promise<typeof state | null> => ({ ...state })),
        toOwner: vi.fn(async (_b: string, _t: string) => { state.withOwner = true }),
        passedOn: vi.fn(() => void counted.push('passedOn'))
      }
      const file = new MemFile()
      let n = 0
      const mk = () => new AskService({ file: file as never, inbox: store, kanban, questions, now: () => clock.t, newId: () => `ask_${++n}` })
      let id = 0
      /** The event of a marked question reaches the app; the task asked `ago` seconds before. */
      const blocks = (kind: 'blocked' | 'block_loop_detected', ago = 0) =>
        store.apply('main', [{ id: ++id, task_id: 't1', run_id: 1, kind, payload: { reason: 'Which?', kind: null, nisso_question: true }, created_at: Math.floor(clock.t / 1000) - ago, board: 'main' }], id, async () => ({ title: 'T', assignee: 'seo' }))
      const event = (kind: string, payload: Record<string, unknown> | null) =>
        store.apply('main', [{ id: ++id, task_id: 't1', run_id: task.runId ?? null, kind, payload, created_at: Math.floor(clock.t / 1000), board: 'main' }], id, async () => ({ title: 'T', assignee: 'seo' }))
      if (o.asked) await blocks(o.asked)
      counted.length = 0
      const restart = () => {
        store = mkStore()
        return mk()
      }
      return { blocks, event, svc: mk(), mk, restart, get store() { return store }, clock, counted, task, state, kanban, questions, calls, file, keys: () => store.items().map((i) => i.key) }
    }

    type Given = Awaited<ReturnType<typeof given>>

    it('its worker is told to block with the question, and nothing is saved', async () => {
      const g = await given({ status: 'running' })
      await expect(g.svc.ask('seo', ASKED)).rejects.toThrow(
        'The owner was not asked: the bot that gave you the task can answer. Block task t1 with the question itself instead: kanban_block with kind "needs_input" and the question in plain text as the reason, without a signal: the question in the first sentence, then at most two sentences of background and the path of a file with the details ' +
          "(on the command line: hermes kanban block t1 --kind needs_input '<your question>'). That bot reads it first, and the owner gets it if that bot cannot answer."
      )
      expect(g.keys()).toEqual([])
      expect(g.file.data).toBeUndefined()
      expect(g.questions.toOwner).not.toHaveBeenCalled()
    })

    it('a refused question leaves the earlier one as it was', async () => {
      const g = await given({ status: 'running' })
      g.state.giver = false
      const { askId } = await g.svc.ask('seo', ASKED)
      g.state.giver = true
      await expect(g.svc.ask('seo', { ...ASKED, question: 'Again?' })).rejects.toThrow('Block task t1')
      expect(g.svc.getAnswer('seo', askId).status).toBe('waiting')
      expect(g.keys()).toEqual(['ask:seo:t1'])
    })

    it('another bot may ask about a running task', async () => {
      const g = await given({ status: 'running' })
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_1' })
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.questions.toOwner).not.toHaveBeenCalled()
      expect(g.counted).toEqual([])
    })

    it.each(['nim', 'seo'])('%s passes the held question on: one item, and the held one never comes', async (bot) => {
      const g = await given({ asked: 'blocked' })
      expect(g.store.isHeld(KEY)).toBe(true)
      expect(await g.svc.ask(bot, ASKED)).toEqual({ askId: 'ask_1', passedOn: true })
      expect(g.keys()).toEqual([`ask:${bot}:t1`])
      expect(g.questions.look).toHaveBeenCalledExactlyOnceWith('main', 't1')
      expect(g.questions.toOwner).toHaveBeenCalledExactlyOnceWith('main', 't1')
      g.clock.t += HOLD_S * 1000
      expect(g.store.releaseHeld()).toEqual([])
      expect(g.keys()).toEqual([`ask:${bot}:t1`])
      expect(g.counted).toEqual(['passedOn'])
    })

    it('passes on one that the owner has already: one item, not counted again', async () => {
      const g = await given({ asked: 'blocked' })
      g.clock.t += HOLD_S * 1000
      g.store.settleReleased(g.store.releaseHeld()[0], false)
      g.state.withOwner = true
      expect(g.keys()).toEqual([KEY])
      await g.svc.ask('nim', ASKED)
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.counted).toEqual(['timedOut'])
    })

    it('the engine did not hear of the release: the owner had the question all the same', async () => {
      const g = await given({ asked: 'blocked' })
      g.clock.t += HOLD_S * 1000
      g.store.settleReleased(g.store.releaseHeld()[0], false)
      await g.svc.ask('nim', ASKED)
      expect(g.questions.toOwner).toHaveBeenCalledTimes(1)
      expect(g.counted).toEqual(['timedOut'])
    })

    it('passes on one that is being released: counted as passed on only', async () => {
      const g = await given({ asked: 'blocked' })
      g.clock.t += HOLD_S * 1000
      const [item] = g.store.releaseHeld()
      g.state.withOwner = true
      await g.svc.ask('nim', ASKED)
      expect(g.store.settleReleased(item, false)).toBeNull()
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.counted).toEqual(['passedOn'])
    })

    it('the engine cannot be told: the question stays, and it is logged', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => err.mockRestore())
      const g = await given({ asked: 'blocked' })
      g.questions.toOwner.mockRejectedValueOnce(new EngineHttpError(500, ''))
      await g.svc.ask('nim', ASKED)
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.svc.getAnswer('nim', 'ask_1').status).toBe('waiting')
      expect(err).toHaveBeenCalledTimes(1)
    })

    it('no giver: the worker asks the owner as before', async () => {
      const g = await given({ status: 'running' })
      g.state.giver = false
      expect(await g.svc.ask('seo', ASKED)).toEqual({ askId: 'ask_1' })
      expect(g.keys()).toEqual(['ask:seo:t1'])
    })

    it('switched off, an older engine or no answer from it: as before', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => err.mockRestore())
      for (const status of ['running', 'blocked']) {
        for (const fails of [false, true]) {
          const g = await given({ status })
          if (fails) g.questions.look.mockRejectedValue(new EngineHttpError(500, ''))
          else g.questions.look.mockResolvedValue(null)
          expect(await g.svc.ask('seo', ASKED)).toEqual({ askId: 'ask_1' })
          expect(g.keys()).toEqual(['ask:seo:t1'])
          expect(g.questions.toOwner).not.toHaveBeenCalled()
          expect(g.counted).toEqual([])
          expect(err).toHaveBeenCalledTimes(fails ? 1 : 0)
          err.mockClear()
        }
      }
    })

    it('a question without a task does not ask the engine', async () => {
      const g = await given()
      await g.svc.ask('seo', { question: 'Q' })
      expect(g.questions.look).not.toHaveBeenCalled()
    })

    it("the owner's answer goes on the task, then the task is ready", async () => {
      const g = await given({ asked: 'blocked' })
      await g.svc.ask('nim', ASKED)
      await g.svc.answer('ask:nim:t1', 'Blue')
      expect(g.calls).toEqual([expect.stringContaining('(ask_1): Blue'), 'ready main t1'])
      expect(g.store.items()).toMatchObject([{ key: 'ask:nim:t1', closed: { reason: 'answered' } }])
    })

    it('the question over the limit, in triage: one item, and the answer moves the task, also after a restart', async () => {
      const g = await given({ status: 'triage', asked: 'block_loop_detected' })
      expect(g.keys()).toEqual([KEY])
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_1', passedOn: true })
      expect(g.keys()).toEqual(['ask:nim:t1'])
      // The engine has no open question there, and the owner had it from the start.
      expect(g.questions.toOwner).not.toHaveBeenCalled()
      expect(g.counted).toEqual([])
      // Asked again, better: its own item of the task is gone by now.
      expect(await g.svc.ask('nim', { ...ASKED, question: 'Blue or red?' })).toEqual({ askId: 'ask_2', supersededAskId: 'ask_1', passedOn: true })
      await g.mk().answer('ask:nim:t1', 'Blue')
      expect(g.calls).toEqual([expect.stringContaining('(ask_2): Blue'), 'ready main t1'])
    })

    it('closed without an answer, the task leaves triage too', async () => {
      const g = await given({ status: 'triage', asked: 'block_loop_detected' })
      await g.svc.ask('nim', ASKED)
      await g.svc.closeAsk(g.store.items()[0])
      expect(g.calls).toEqual([`comment ${InboxActions.NO_ANSWER_TEXT}`, 'ready main t1'])
    })

    it('the event of the question comes after it was passed on: still one item, counted once', async () => {
      const g = await given()
      await g.svc.ask('nim', ASKED)
      expect(await g.blocks('blocked', 20)).toEqual([])
      expect(g.store.isHeld(KEY)).toBe(false)
      g.clock.t += HOLD_S * 1000
      expect(g.store.releaseHeld()).toEqual([])
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect([...g.counted].sort()).toEqual(['asked', 'passedOn'])
    })

    it('the same when the engine could not say that there was a question', async () => {
      const g = await given()
      g.questions.look.mockResolvedValue(null)
      await g.svc.ask('nim', ASKED)
      await g.blocks('blocked', 20)
      expect(g.store.isHeld(KEY)).toBe(false)
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect([...g.counted].sort()).toEqual(['asked', 'passedOn'])
    })

    it('the event of the one in triage comes late: one item, and the answer moves the task, also after a restart', async () => {
      const g = await given({ status: 'triage' })
      await g.svc.ask('nim', ASKED)
      expect(await g.blocks('block_loop_detected', 20)).toEqual([])
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.counted).toEqual(['triaged'])
      await g.svc.ask('nim', { ...ASKED, question: 'Blue or red?' })
      await g.mk().answer('ask:nim:t1', 'Blue')
      expect(g.calls).toEqual([expect.stringContaining('(ask_2): Blue'), 'ready main t1'])
    })

    it('a new question of the task is not taken for the one that was passed on', async () => {
      const g = await given({ asked: 'blocked' })
      await g.svc.ask('nim', ASKED)
      g.clock.t += 60_000
      // The task went on without the owner's answer, and asks something else.
      await g.blocks('blocked')
      expect(g.store.isHeld(KEY)).toBe(true)
      g.store.dropHeld(KEY)
      await g.svc.answer('ask:nim:t1', 'Blue')
      // Also when its event is as old as the answered one.
      await g.blocks('blocked', 60)
      expect(g.store.isHeld(KEY)).toBe(true)
    })

    describe('the worker asks the owner, then blocks its task without the signal', () => {
      const ways = [
        ['answers', (s: AskService) => s.answer('ask:seo:t1', 'Blue'), '(ask_1): Blue'],
        ['closes', (s: AskService, g: Given) => s.closeAsk(g.store.items().find((i) => i.ask)!), InboxActions.NO_ANSWER_TEXT]
      ] as const
      const garbled = 'Which?\n\n{"type":"ask","ask_id":"ask_1"}'
      /** The switch is off, or on and no bot gave the task. The engine tells of the release as it does for real. */
      async function asked(on: boolean, reason = 'Which?', over: Partial<Parameters<AskService['ask']>[1]> = {}) {
        const g = await given({ status: 'running' })
        if (on) g.state.giver = false
        else g.questions.look.mockResolvedValue(null)
        g.kanban.ready.mockImplementation(async () => {
          g.calls.push('ready')
          await g.event('unblocked', null)
        })
        await g.svc.ask('seo', { ...ASKED, ...over })
        g.clock.t += 8_000
        g.task.status = 'blocked'
        await g.event('blocked', { reason, kind: 'needs_input' })
        return g
      }
      const open = (g: Given) => g.store.items().filter((i) => !i.closed).map((i) => i.key)

      for (const on of [false, true]) for (const again of [false, true]) for (const reason of ['Which?', garbled])
        it.each(ways)(`switch ${on ? 'on, no giver' : 'off'}${again ? ', after a restart' : ''}, ${reason === garbled ? 'garbled' : 'plain'}: the owner %s it, the task goes on and no card is left`, async (_way, act, told) => {
          const g = await asked(on, reason)
          expect(open(g).sort()).toEqual(['ask:seo:t1', KEY])
          await act(again ? g.restart() : g.svc, g)
          // `closeAsk` leaves the card to its caller.
          g.store.close('ask:seo:t1', 'answered')
          expect(g.calls).toEqual([expect.stringContaining(told), 'ready'])
          expect(g.calls[0]).not.toContain('earlier')
          expect(open(g)).toEqual([])
        })

      it.each(ways)('a block of a later attempt is not its own: the owner %s the first, and the other stays', async (_way, act) => {
        const g = await asked(false)
        await g.event('unblocked', null)
        g.task.runId = 2
        await g.event('claimed', null)
        g.clock.t += 60_000
        await g.event('blocked', { reason: 'Delete it?', kind: 'needs_input' })
        await act(g.restart(), g)
        expect(g.calls).toEqual([expect.stringContaining('About an earlier question')])
        expect(open(g)).toContain(KEY)
      })

      it('the same bot asked from a conversation, as the one that gave the task: not its own block', async () => {
        const g = await asked(false, 'Other?', { origin: { storedId: 's1', profile: 'seo' } })
        await g.svc.answer('ask:seo:t1', 'Blue')
        expect(g.calls).toEqual([expect.stringContaining('About an earlier question')])
      })

      it('which attempt it was is not known, on either side: released', async () => {
        for (const missing of ['ask', 'block', 'older app']) {
          const g = await given({ status: 'running' })
          g.questions.look.mockResolvedValue(null)
          if (missing === 'ask') g.task.runId = undefined
          await g.svc.ask('seo', ASKED)
          if (missing === 'older app') delete (g.file.data as { asks: { attempt?: unknown }[] }).asks[0].attempt
          g.task.runId = missing === 'block' ? null : 2
          g.clock.t += 8_000
          g.task.status = 'blocked'
          await g.event('blocked', { reason: 'Which?', kind: 'needs_input' })
          await g.mk().answer('ask:seo:t1', 'Blue')
          expect(g.calls, missing).toEqual([expect.stringContaining('(ask_1): Blue'), 'ready main t1'])
        }
      })
    })

    describe('the task waits with a newer question by the time the owner deals with an older one', () => {
      /** What the owner does with the older card, and what the bots read then. */
      const ways = [
        ['answers', (g: Given, key: string) => g.mk().answer(key, 'Blue'), '(ask_1): Blue'],
        ['closes', (g: Given, key: string) => g.mk().closeAsk(g.store.items().find((i) => i.key === key)!), InboxActions.NO_ANSWER_TEXT]
      ] as const
      const EARLIER = 'About an earlier question of this task (ask_1: "Which colour?"), not about what the task waits for now.\n'
      /** The owner moved the task on the board, and its worker went on. */
      const movesOn = async (g: Given) => {
        g.clock.t += 60_000
        await g.event('unblocked', null)
        await g.event('claimed', null)
        g.clock.t += 60_000
      }

      it.each(ways)('passed on, went on, asks another: the owner %s the first, and the other stays held', async (_way, act, told) => {
        const g = await given({ asked: 'blocked' })
        await g.svc.ask('nim', ASKED)
        await movesOn(g)
        await g.blocks('blocked')
        await act(g, 'ask:nim:t1')
        expect(g.calls).toEqual([expect.stringContaining(told)])
        expect(g.calls[0]).toContain(EARLIER)
        expect(g.store.isHeld(KEY)).toBe(true)
        g.clock.t += HOLD_S * 1000
        expect(g.store.releaseHeld().map((i) => i.key)).toEqual([KEY])
      })

      it.each(ways)('asked about while it ran, then blocked: the owner %s the first, and the task still waits', async (_way, act) => {
        const g = await given({ status: 'running' })
        await g.svc.ask('nim', ASKED)
        g.clock.t += 60_000
        g.task.status = 'blocked'
        await g.blocks('blocked')
        await act(g, 'ask:nim:t1')
        expect(g.calls).toHaveLength(1)
        expect(g.kanban.ready).not.toHaveBeenCalled()
        expect(g.store.isHeld(KEY)).toBe(true)
      })

      it.each(['a question without the mark', 'a missing key', 'one that the owner got after the wait'])('%s: its card stays open', async (what) => {
        const g = await given({ asked: 'blocked' })
        await g.svc.ask('nim', ASKED)
        await movesOn(g)
        if (what.startsWith('one')) {
          await g.blocks('blocked')
          g.clock.t += HOLD_S * 1000
          g.store.settleReleased(g.store.releaseHeld()[0], false)
        } else await g.event('blocked', { reason: what.startsWith('a m') ? 'x\n\n```nisso-signal\n{"type":"2fa","origin":"https://x.hu"}\n```' : 'Other?', kind: 'needs_input' })
        await g.mk().answer('ask:nim:t1', 'Blue')
        expect(g.kanban.ready).not.toHaveBeenCalled()
        expect(g.store.items().find((i) => i.key === KEY)).toMatchObject({ kind: 'blocked' })
        expect(g.store.items().find((i) => i.key === KEY)!.closed).toBeUndefined()
      })

      it('it comes while the answer is being written: not released either', async () => {
        const g = await given({ asked: 'blocked' })
        await g.svc.ask('nim', ASKED)
        g.kanban.comment.mockImplementationOnce(async () => {
          await movesOn(g)
          await g.blocks('blocked')
        })
        await g.svc.answer('ask:nim:t1', 'Blue')
        expect(g.kanban.ready).not.toHaveBeenCalled()
        expect(g.store.isHeld(KEY)).toBe(true)
      })

      it.each(ways)('the block that it was passed on from, or asked about, is not newer: the owner %s it and the task goes on', async (_way, act) => {
        // Held; its event late; and shown without the mark, which leaves both cards open.
        for (const how of ['held', 'late', 'shown']) {
          const g = await given(how === 'held' ? { asked: 'blocked' } : {})
          if (how === 'shown') {
            g.questions.look.mockResolvedValue(null)
            await g.event('blocked', { reason: 'Which?', kind: 'needs_input' })
          }
          g.clock.t += 5_000
          await g.svc.ask('nim', ASKED)
          if (how === 'late') await g.blocks('blocked', 5)
          g.clock.t += 60_000
          await act(g, 'ask:nim:t1')
          expect(g.calls, how).toEqual([expect.not.stringContaining('earlier'), 'ready main t1'])
        }
      })

      it('a card made from a snapshot of the board does not count as newer: its time is that of the snapshot', async () => {
        const g = await given()
        await g.svc.ask('nim', ASKED)
        g.clock.t += 60_000
        g.store.seedOpen('main', [{ id: 't1', title: 'T', assignee: 'seo', status: 'blocked', blockKind: 'needs_input' }])
        await g.svc.answer('ask:nim:t1', 'Blue')
        expect(g.kanban.ready).toHaveBeenCalledTimes(1)
      })
    })

    it.each(['switched off', 'no answer from the engine'])('%s while a question is held: passing it on ends it', async (why) => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => err.mockRestore())
      const g = await given({ asked: 'blocked' })
      if (why === 'switched off') g.questions.look.mockResolvedValue(null)
      else g.questions.look.mockRejectedValue(new EngineHttpError(500, ''))
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_1', passedOn: true })
      expect(g.questions.toOwner).toHaveBeenCalledExactlyOnceWith('main', 't1')
      g.clock.t += HOLD_S * 1000
      expect(g.store.releaseHeld()).toEqual([])
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.counted).toEqual(['passedOn'])
      // Asked again, better: the same question, so the same one in the numbers.
      expect((await g.svc.ask('nim', { ...ASKED, question: 'Blue or red?' })).passedOn).toBe(true)
      expect(g.counted).toEqual(['passedOn'])
    })

    it('switched off while the owner has the question, or has it from triage: one item', async () => {
      const g = await given({ asked: 'blocked' })
      g.clock.t += HOLD_S * 1000
      g.store.settleReleased(g.store.releaseHeld()[0], false)
      g.questions.look.mockResolvedValue(null)
      await g.svc.ask('nim', ASKED)
      expect(g.keys()).toEqual(['ask:nim:t1'])
      expect(g.questions.toOwner).toHaveBeenCalledTimes(1)
      expect(g.counted).toEqual(['timedOut'])

      const t = await given({ status: 'triage', asked: 'block_loop_detected' })
      t.questions.look.mockResolvedValue(null)
      await t.svc.ask('nim', ASKED)
      expect(t.keys()).toEqual(['ask:nim:t1'])
      await t.svc.answer('ask:nim:t1', 'Blue')
      expect(t.kanban.ready).toHaveBeenCalledTimes(1)
    })

    it.each(['in time', 'late'])('passed on from blocked (event %s), then moved to triage: an answer does not start the task', async (event) => {
      const g = await given(event === 'late' ? {} : { asked: 'blocked' })
      await g.svc.ask('nim', ASKED)
      if (event === 'late') await g.blocks('blocked', 20)
      g.task.status = 'triage'
      g.state.open = false
      await g.mk().answer('ask:nim:t1', 'Blue')
      expect(g.calls).toEqual([expect.stringContaining('(ask_1): Blue')])
    })

    it('moved to triage while its question is held, and the app has not heard of that yet: no answer starts it', async () => {
      const g = await given({ asked: 'blocked' })
      g.task.status = 'triage'
      g.state.open = false
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_1' })
      await g.svc.answer('ask:nim:t1', 'Blue')
      expect(g.kanban.ready).not.toHaveBeenCalled()
    })

    it('asked again after the task moved to triage: an ordinary question', async () => {
      const g = await given({ asked: 'blocked' })
      await g.svc.ask('nim', ASKED)
      g.task.status = 'triage'
      g.state.open = false
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_2', supersededAskId: 'ask_1' })
      await g.svc.answer('ask:nim:t1', 'Blue')
      expect(g.kanban.ready).not.toHaveBeenCalled()
    })

    it('asked again after the engine could not be told: it is told then, and the question counts once', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => err.mockRestore())
      const g = await given({ asked: 'blocked' })
      g.questions.toOwner.mockRejectedValueOnce(new EngineHttpError(500, ''))
      await g.svc.ask('nim', ASKED)
      await g.svc.ask('nim', ASKED)
      expect(g.questions.toOwner).toHaveBeenCalledTimes(2)
      expect(g.state.withOwner).toBe(true)
      expect(g.counted).toEqual(['passedOn'])
    })

    it('an idea in triage is not started by an answer', async () => {
      const g = await given({ status: 'triage' })
      expect(await g.svc.ask('nim', ASKED)).toEqual({ askId: 'ask_1' })
      await g.svc.answer('ask:nim:t1', 'Blue')
      expect(g.kanban.comment).toHaveBeenCalledTimes(1)
      expect(g.kanban.ready).not.toHaveBeenCalled()
    })
  })
})

describe('AskService when the engine does not answer for a moment', () => {
  const busy = () => new Error('connect ECONNREFUSED 127.0.0.1:59500')
  it('a message whose task cannot be looked up goes out all the same, without the task line', async () => {
    const { svc, items } = setup()
    await svc.message('seo', { message: 'Done', taskId: 't9' })
    expect(items[0].summary).toBe('Done')
  })
  it('the lookup of a task is tried again, and the question goes its usual way', async () => {
    const { svc, kanban, items } = setup({ tasks: { b: { t1: 'running' } } })
    kanban.task.mockRejectedValueOnce(busy())
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await svc.ask('seo', { question: 'Q', why: 'W', taskId: 't1', board: 'b' })
    expect(r.askId).toBeTruthy()
    expect(kanban.task).toHaveBeenCalledTimes(2)
    expect(items[0].ask?.board).toBe('b')
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })
  it('with the board given, the question is taken even if the engine never answers, and the cause is logged', async () => {
    const { svc, kanban, items } = setup({ tasks: { b: { t1: 'running' } } })
    kanban.task.mockRejectedValue(busy())
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await svc.ask('seo', { question: 'Go ahead?', why: 'W', details: '~/daily.md', taskId: 't1', board: 'b' })
    expect(r.passedOn).toBeUndefined()
    expect(kanban.task).toHaveBeenCalledTimes(3)
    expect(items[0]).toMatchObject({ kind: 'ask', ask: { question: 'Go ahead?', details: '~/daily.md', taskId: 't1', board: 'b', expectsAnswer: true } })
    expect(errors).toHaveBeenCalledWith('[inbox] looking up t1 on b failed', expect.objectContaining({ message: expect.stringContaining('ECONNREFUSED') }))
    errors.mockRestore()
  })
  it('without the board it is refused as before, after the tries', async () => {
    const { svc, kanban } = setup({ tasks: { b: { t1: 'running' } } })
    kanban.boards.mockRejectedValue(busy())
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(svc.ask('seo', { question: 'Q', why: 'W', taskId: 't1' })).rejects.toThrow('inbox.taskLookupFailed')
    expect(kanban.boards).toHaveBeenCalledTimes(3)
    errors.mockRestore()
  })
  it('a task that is not there is not tried again', async () => {
    const { svc, kanban } = setup({ tasks: { b: {} } })
    await expect(svc.ask('seo', { question: 'Q', why: 'W', taskId: 't1', board: 'b' })).rejects.toThrow('inbox.noTaskOnBoard')
    expect(kanban.task).toHaveBeenCalledTimes(1)
  })
})
