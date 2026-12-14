// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AskService, type AskKanban } from './asks'
import { EngineHttpError } from '../engine-api/http'
import { InboxActions } from './actions'
import type { InboxItem } from '../../shared/inbox'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InboxStore } from './store'
import { StateFile } from '../state-file'

const H = 3600 * 1000
class MemFile {
  data: unknown = undefined
  read<T>(fb: T): T { return this.data === undefined ? fb : (JSON.parse(JSON.stringify(this.data)) as T) }
  write(v: unknown): void { this.data = JSON.parse(JSON.stringify(v)) }
}

function setup(opts: { tasks?: Record<string, Record<string, string>>; file?: MemFile; clock?: { t: number } } = {}) {
  const tasks = opts.tasks ?? {}
  const file = opts.file ?? new MemFile()
  const clock = opts.clock ?? { t: 1_000_000_000_000 }
  const items: InboxItem[] = []
  const inbox = {
    upsertExternal: vi.fn((i: InboxItem) => { const x = items.findIndex((y) => y.key === i.key); if (x >= 0) items[x] = i; else items.push(i); return true }),
    resolve: vi.fn((k: string) => { const x = items.findIndex((y) => y.key === k); if (x >= 0) items.splice(x, 1) }),
    close: vi.fn(),
    items: () => items
  }
  const notFound = () => new EngineHttpError(404, '{}')
  const kanban = {
    taskStatus: vi.fn(async (b: string, t: string) => { const s = tasks[b]?.[t]; if (!s) throw notFound(); return s }),
    comment: vi.fn(async (_b: string, _t: string, _x: string) => {}),
    ready: vi.fn(async (_b: string, _t: string) => {}),
    boards: vi.fn(async () => Object.keys(tasks))
  } satisfies AskKanban
  let n = 0
  const mkSvc = () => new AskService({ file: file as never, inbox, kanban, now: () => clock.t, newId: () => `ask_${++n}` })
  const svc = mkSvc()
  const emitted: InboxItem[][] = []
  svc.on('items', (i: InboxItem[]) => emitted.push(i))
  return { svc, inbox, kanban, items, emitted, file, clock, mkSvc }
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
  it('closeAsk sends the no-answer text and marks no_answer; expired sets status expired', async () => {
    const { svc, kanban, items, inbox } = setup({ tasks: { b: { t1: 'blocked', t2: 'blocked' } } })
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.ask('seo', { question: 'Q', taskId: 't2' })
    await svc.closeAsk(items.find((i) => i.key === 'ask:seo:t1')!, 'no-answer')
    expect(kanban.comment).toHaveBeenCalledWith('b', 't1', InboxActions.NO_ANSWER_TEXT)
    expect(kanban.ready).toHaveBeenCalledWith('b', 't1')
    const a = svc.getAnswer('seo', 'ask_1')
    expect(a.status).toBe('answered')
    expect(a.no_answer).toBe(true)
    await svc.closeAsk(items.find((i) => i.key === 'ask:seo:t2')!, 'expired')
    expect(svc.getAnswer('seo', 'ask_2').status).toBe('expired')
    expect(inbox.close).not.toHaveBeenCalled()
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
    const { svc, items, emitted } = setup()
    const { messageId } = await svc.message('seo', { message: 'The report is done', taskId: 't1' })
    expect(items[0].key).toBe(`ask-msg:seo:${messageId}`)
    expect(items[0].ask?.expectsAnswer).toBe(false)
    expect(items[0].summary).toBe('The report is done\n\nTask: t1')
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
        taskStatus: vi.fn(async () => 'blocked'), comment: vi.fn(async () => {}), ready: vi.fn(async () => {}), boards: vi.fn(async () => ['main'])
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
})
