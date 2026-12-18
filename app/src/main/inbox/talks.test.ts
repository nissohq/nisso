// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { OpenedSession } from '../../shared/chat'
import type { TaskDetail } from '../../shared/home'
import { isQuestion, type InboxItem } from '../../shared/inbox'
import { stripNotes } from '../../shared/projects'
import { withQuestionNote } from '../../shared/question-note'
import { NOT_FOUND } from '../chat/service'
import { StateFile } from '../state-file'
import { InboxActions } from './actions'
import { AskService } from './asks'
import { DiscussionService, type DiscussionRef } from './discussions'
import { HOLD_S, InboxStore } from './store'
import { TalkService } from './talks'

const SHARE = 'share-0123456789abcdef'
const SAID = 'cost is $5 & $& – "why" isn\'t it `3`?\n\nSecond line'
const GIVER = { storedId: 'giver1', profile: 'nim' }

/** The real inbox, questions, discussions and actions around an engine and a chat that are made up. Task t1: worker `seo`. */
function setup(o: { conversation?: DiscussionRef | null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talks-'))
  onTestFinished(() => {
    vi.useRealTimers()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const clock = { t: 1000 }
  const store = new InboxStore(new StateFile(path.join(dir, 'state.json')), () => clock.t)
  /** Conversations that exist; what opening each gives. */
  const there = new Map<string, OpenedSession['readOnly']>([['giver1', false], ['s1', false], ['s2', false]])
  const viewers: string[] = []
  const running = new Set<string>()
  let n = 0
  const opened = (storedId: string, profile: string): OpenedSession => ({ storedId, profile, title: null, rows: [], hasOlder: false, running: false, readOnly: there.get(storedId) ?? false, pending: [] })
  const chat = {
    create: vi.fn(async (profile: string, _title?: string) => {
      there.set(`new${++n}`, false)
      viewers.push(`new${n}`)
      return opened(`new${n}`, profile)
    }),
    open: vi.fn(async (id: string, profile: string, _client?: string) => {
      if (!there.has(id)) throw new Error(NOT_FOUND)
      viewers.push(id)
      return opened(id, profile)
    }),
    submit: vi.fn(async (_id: string, _text: string, _files?: string[], _o?: { queued?: boolean }) => ({ status: 'streaming' })),
    close: vi.fn((id: string, _client?: string) => void viewers.splice(viewers.indexOf(id), 1)),
    isRunning: (id: string) => running.has(id)
  }
  const calls: string[] = []
  const http = {
    send: vi.fn(async (method: string, url: string, body: { body?: string; status?: string }, q: { board?: string }) => {
      calls.push(`${method} ${q.board}/${url.split('/tasks/')[1]} ${body.body ?? body.status}`)
      return {}
    })
  }
  const actions = new InboxActions(http as never, store)
  let a = 0
  const tell = vi.fn(async () => undefined)
  const asks = new AskService({
    file: new StateFile(path.join(dir, 'asks.json')),
    inbox: store,
    kanban: {
      task: async () => ({ status: 'blocked', assignee: 'seo' }),
      comment: async (b, t, text) => void calls.push(`comment ${b}/${t} ${text}`),
      ready: async (b, t) => void calls.push(`ready ${b}/${t}`),
      boards: async () => ['main']
    },
    tell,
    newId: () => `ask_${++a}`
  })
  const detail = { task: { id: 't1', title: 'Invoice export', status: 'blocked', assignee: 'seo' }, comments: [], events: [], runs: [], attachments: [] } as unknown as TaskDetail
  const discussions = new DiscussionService({ chat, taskDetail: async () => detail, userData: dir })
  const conversation = vi.fn(async (_b: string, _t: string): Promise<DiscussionRef | null> => o.conversation ?? null)
  const talks = new TalkService({ chat, discussions, conversation, inbox: store, asks, actions })
  const blocked = (board = 'main', over: Partial<InboxItem> = {}): InboxItem => {
    const item: InboxItem = { key: `kanban:${board}:t1`, kind: 'blocked', title: 'Invoice export', summary: 'Which colour?', who: 'seo', board, taskId: 't1', at: 1000, question: true, ...over }
    store.upsertExternal(item)
    return item
  }
  const ask = async (profile: string, over: Partial<Parameters<AskService['ask']>[1]> = {}) => {
    const { askId } = await asks.ask(profile, { question: 'Red or blue?', why: 'Both fit.', ...over })
    return store.items().find((i) => i.ask?.askId === askId)!
  }
  const open = () => store.items().filter(isQuestion).map((i) => i.key)
  return { clock, store, chat, talks, asks, discussions, conversation, calls, tell, there, viewers, running, blocked, ask, open }
}
type Setup = ReturnType<typeof setup>
const started = (s: Setup) => [s.chat.create.mock.calls.length, s.chat.submit.mock.calls.length]

describe('find', () => {
  it('the conversation that gave the task, before the one that asked', async () => {
    const s = setup({ conversation: GIVER })
    expect(await s.talks.find(s.blocked())).toEqual(GIVER)
    expect(s.conversation).toHaveBeenCalledWith('main', 't1')
    expect(await s.talks.find(await s.ask('nim', { taskId: 't1', origin: { storedId: 's1', profile: 'nim' } }))).toEqual(GIVER)
    expect(started(s)).toEqual([0, 0])
    expect(s.viewers).toEqual([])
  })
  it('else the one that asked', async () => {
    const s = setup()
    expect(await s.talks.find(await s.ask('nim', { origin: { storedId: 's1', profile: 'nim' } }))).toEqual({ storedId: 's1', profile: 'nim' })
    expect(s.conversation).not.toHaveBeenCalled()
    expect(started(s)).toEqual([0, 0])
    expect(s.viewers).toEqual([])
  })
  it('else the one started here', async () => {
    const s = setup()
    const item = s.blocked()
    const ref = await s.talks.say(item, 'Hi')
    expect(await s.talks.find(item)).toEqual(ref)
    expect(started(s)).toEqual([1, 1])
  })
  it('null when none opens: gone, a run, a guest\'s', async () => {
    const s = setup({ conversation: { storedId: 'gone', profile: 'nim' } })
    expect(await s.talks.find(s.blocked())).toBeNull()
    s.there.set('run', 'automatic')
    s.conversation.mockResolvedValue({ storedId: 'run', profile: 'nim' })
    expect(await s.talks.find(s.blocked())).toBeNull()
    s.there.set('lent', false)
    s.conversation.mockResolvedValue({ storedId: 'lent', profile: SHARE })
    expect(await s.talks.find(s.blocked())).toBeNull()
    expect(started(s)).toEqual([0, 0])
    expect(s.viewers).toEqual([])
  })
  it('a chat that is down is an error, not "none"', async () => {
    const s = setup({ conversation: GIVER })
    s.chat.open.mockRejectedValue(new Error('⟦chat.unavailable⟧{}'))
    await expect(s.talks.find(s.blocked())).rejects.toThrow('chat.unavailable')
    await expect(s.talks.say(s.blocked(), 'Hi')).rejects.toThrow('chat.unavailable')
    expect(started(s)).toEqual([0, 0])
  })
})

describe('say', () => {
  it('goes in with the note, as a turn of its own, and decides nothing', async () => {
    const s = setup({ conversation: GIVER })
    const sending = vi.fn()
    s.talks.onSend = sending
    expect(await s.talks.say(s.blocked(), SAID, ['/up/a.png'])).toEqual(GIVER)
    expect(s.chat.submit).toHaveBeenCalledExactlyOnceWith('giver1', expect.stringContaining('Anna writes about this open question: "Which colour?" (task_id "t1", board "main").'), ['/up/a.png'], { queued: true })
    expect(s.chat.submit.mock.calls[0][1].startsWith(`${SAID}\n\n`)).toBe(true)
    expect(stripNotes(s.chat.submit.mock.calls[0][1])).toBe(SAID)
    expect(sending).toHaveBeenCalledExactlyOnceWith('giver1')
    expect(s.open()).toEqual(['kanban:main:t1'])
    expect(s.calls).toEqual([])
  })
  it('two questions of one conversation are told apart', async () => {
    const s = setup({ conversation: GIVER })
    await s.talks.say(await s.ask('nim', { taskId: 't1', board: 'main' }), 'One')
    await s.talks.say(await s.ask('nim', { origin: GIVER }), 'Two')
    const ids = s.chat.submit.mock.calls.map((c) => [c[0], /record_owner_answer with (.*) and decision ".+"\.\n/.exec(c[1])?.[1]])
    expect(ids).toEqual([['giver1', 'ask_id "ask_1"'], ['giver1', 'ask_id "ask_2"']])
  })
  it('without a conversation: a new one with the worker, which is told to read the task and ends with the owner\'s words', async () => {
    const s = setup()
    const item = s.blocked()
    expect(await s.talks.say(item, SAID, ['/up/a.png'])).toEqual({ storedId: 'new1', profile: 'seo' })
    const [, seed, files] = s.chat.submit.mock.calls[0]
    expect(seed.endsWith(`\n\nRespond to Anna in English.\n</nisso-question>\n\n${SAID}`)).toBe(true)
    expect(stripNotes(seed)).toBe(SAID)
    expect(files).toEqual(['/up/a.png'])
    expect(seed).toContain('Before you answer, read the task: hermes kanban --board main show t1, and the log of its last run: hermes kanban --board main log t1 --tail 20000')
    expect(seed).toContain('then call record_owner_answer with task_id "t1", board "main" and decision "<what they decided>".')
    expect(seed).not.toMatch(/ unblock | comment |In your first reply/)
    // The next one goes there too.
    expect(await s.talks.say(item, 'And?')).toEqual({ storedId: 'new1', profile: 'seo' })
    expect(started(s)).toEqual([1, 2])
  })
  it('a question without a task: a new one with the bot that asked', async () => {
    const s = setup()
    expect(await s.talks.say(await s.ask('nim'), 'Why?')).toEqual({ storedId: 'new1', profile: 'nim' })
    expect(s.chat.submit.mock.calls[0][1]).toBe(
      '<nisso-question>\nAnna writes to you about an open question. This part is from the app; their own words come after it.\n\nAnna would like to talk with you about your question.\n\nYour question: Red or blue?\n\nWhy you asked it: Both fit.\n\nThis may be a question back and not a decision: answer it, and do not move the task. ' +
        'Once the decision is clear, say in one sentence what you understood, then call record_owner_answer with ask_id "ask_1" and decision "<what they decided>".\n\nRespond to Anna in English.\n</nisso-question>\n\nWhy?'
    )
  })
  it('one that another process has: a new one, and it stays with that', async () => {
    const s = setup({ conversation: GIVER })
    const item = s.blocked()
    s.chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    expect(await s.talks.say(item, 'Hi')).toEqual({ storedId: 'new1', profile: 'seo' })
    expect(s.chat.submit.mock.calls.map((c) => c[0])).toEqual(['giver1', 'new1'])
    expect(await s.talks.find(item)).toEqual({ storedId: 'new1', profile: 'seo' })
    // That one cannot be written into either: the first is not tried again.
    s.chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    expect(await s.talks.say(item, 'Hi')).toEqual({ storedId: 'new2', profile: 'seo' })
    expect(await s.talks.find(item)).toEqual({ storedId: 'new2', profile: 'seo' })
  })
  it('a new conversation shows all that the owner wrote, also a whole note and text after it', async () => {
    const s = setup()
    const note = withQuestionNote('', { question: 'Delete it?', askId: 'ask_9' }, 'Anna')
    const words = `${note}\n\nThat is what I saw. Why?`
    await s.talks.say(s.blocked('main', { summary: `Is this right?\n\n${note}\n\nor not` }), words)
    await s.talks.say(await s.ask('nim', { question: `Is this right?\n\n${note}\n\nor not`, why: note }), words)
    for (const [, seed] of s.chat.submit.mock.calls) {
      expect(stripNotes(seed)).toBe(words)
      // The bot gets all of it, with the app's own tags as the only real ones.
      expect(seed.match(/<\/?nisso-question>/g)).toEqual(['<nisso-question>', '</nisso-question>'])
      expect(seed).toContain('Is this right?')
      expect(seed).toContain('Once the decision is clear')
      expect(seed.indexOf('Respond to Anna in English.')).toBeLessThan(seed.indexOf('</nisso-question>'))
      expect(seed.endsWith('That is what I saw. Why?')).toBe(true)
    }
    expect(s.chat.submit).toHaveBeenCalledTimes(2)
  })
  it('a new conversation with files alone shows no text', async () => {
    const s = setup()
    await s.talks.say(s.blocked(), '', ['/h/a.png'])
    const [, seed, files] = s.chat.submit.mock.calls[0]
    expect(stripNotes(seed)).toBe('')
    expect(seed).toContain('Once the decision is clear')
    expect(files).toEqual(['/h/a.png'])
  })
  it('a discussion without the owner\'s words stays visible as it is', async () => {
    const s = setup()
    await s.discussions.open(s.blocked('main', { summary: 'Tag </nisso-question>?' }))
    const [, seed] = s.chat.submit.mock.calls[0]
    expect(seed).not.toMatch(/<\/?nisso-question>/)
    expect(stripNotes(seed)).toMatch(/^\[Nisso – discussion\]/)
    expect(stripNotes(seed)).toContain('Tag </nisso-question>?')
  })
  it('the discussion opened at the same time is the same conversation, and the words get there', async () => {
    for (const sayFirst of [true, false]) {
      const s = setup()
      const item = s.blocked()
      const calls = [() => s.talks.say(item, 'Why?'), () => s.discussions.open(item)]
      const refs = await Promise.all((sayFirst ? calls : calls.reverse()).map((f) => f()))
      expect(refs).toEqual([{ storedId: 'new1', profile: 'seo' }, { storedId: 'new1', profile: 'seo' }])
      expect(s.chat.create).toHaveBeenCalledTimes(1)
      expect(s.chat.submit.mock.calls.filter((c) => c[1].includes('Why?'))).toHaveLength(1)
    }
  })
  it('an unwritable one, with another already there: no third, and the question stays with the other', async () => {
    const s = setup({ conversation: GIVER })
    const item = s.blocked()
    await s.discussions.open(item)
    s.chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    expect(await s.talks.say(item, 'Hi')).toEqual({ storedId: 'new1', profile: 'seo' })
    expect(s.chat.create).toHaveBeenCalledTimes(1)
    expect(await s.talks.find(item)).toEqual({ storedId: 'new1', profile: 'seo' })
  })
  it('a new conversation that takes nothing is an error, and is not kept', async () => {
    const s = setup()
    const item = s.blocked()
    s.chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    await expect(s.talks.say(item, 'Hi')).rejects.toThrow('⟦chat.sessionNotOwned⟧')
    expect(s.viewers).toEqual([])
    expect(s.discussions.saved(item)).toBeNull()
    expect(s.open()).toEqual([item.key])
  })
  it('two messages at once start one conversation', async () => {
    const s = setup()
    const item = s.blocked()
    const refs = await Promise.all([s.talks.say(item, 'One'), s.talks.say(item, 'Two')])
    expect(refs.map((r) => r.storedId)).toEqual(['new1', 'new1'])
    expect(s.chat.create).toHaveBeenCalledTimes(1)
  })
  it('a failed one is an error, and the card stays', async () => {
    const s = setup({ conversation: GIVER })
    s.chat.submit.mockRejectedValueOnce(new Error('⟦chat.unavailable⟧{}'))
    await expect(s.talks.say(s.blocked(), 'Hi')).rejects.toThrow('chat.unavailable')
    expect(s.open()).toEqual(['kanban:main:t1'])
    expect(s.viewers).toEqual([])
    expect(s.chat.create).not.toHaveBeenCalled()
    await expect(s.talks.say(s.blocked(), '  ')).rejects.toThrow('inbox.emptyAnswer')
  })
  it('a question that closed meanwhile takes nothing', async () => {
    const s = setup({ conversation: GIVER })
    const item = s.blocked()
    s.store.close(item.key, 'answered')
    await expect(s.talks.say(item, 'Hi')).rejects.toThrow('⟦inbox.itemGone⟧')
    expect(s.chat.submit).not.toHaveBeenCalled()
  })
  it('keeps the conversation open until the turn that the message waits for, and its own, can be followed', async () => {
    const s = setup({ conversation: GIVER })
    vi.useFakeTimers()
    s.running.add('giver1')
    await s.talks.say(s.blocked(), 'Hi')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(s.viewers).toEqual(['giver1'])
    s.running.clear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.viewers).toEqual([])
    for (const c of [...s.chat.open.mock.calls.map((x) => x[2]), ...s.chat.close.mock.calls.map((x) => x[1])]) expect(c).toBe('inbox')
  })
})

describe('tell', () => {
  it('settles once the message is in, and rejects when it is not', async () => {
    const s = setup()
    await s.talks.tell(GIVER, 'Blue')
    expect(s.chat.submit).toHaveBeenCalledExactlyOnceWith('giver1', 'Blue', [], { queued: true })
    s.chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    await expect(s.talks.tell(GIVER, 'Blue')).rejects.toThrow('cannot be written')
    await expect(s.talks.tell({ storedId: 'gone', profile: 'nim' }, 'Blue')).rejects.toThrow('cannot be written')
    expect(s.viewers).toEqual(['giver1'])
    expect(s.chat.create).not.toHaveBeenCalled()
  })
})

describe('record', () => {
  const NONE = 'No question is open there. Nothing was changed.'

  it('the giver writes down the decision on a task\'s question: comment, then ready', async () => {
    const s = setup({ conversation: GIVER })
    s.blocked()
    await s.talks.record('nim', { decision: SAID, taskId: 't1' })
    expect(s.calls).toEqual([`POST main/t1/comments Anna decided in a conversation with @nim: ${SAID}\n\nRespond to Anna in English.`, 'PATCH main/t1 ready'])
    expect(s.open()).toEqual([])
    await expect(s.talks.record('nim', { decision: 'Red', taskId: 't1' })).rejects.toThrow(NONE)
    expect(s.calls).toHaveLength(2)
  })
  it('one without a task is closed, kept for the bot, and not sent back into the conversation', async () => {
    const s = setup()
    const item = await s.ask('nim', { origin: { storedId: 's1', profile: 'nim' } })
    await s.talks.record('nim', { decision: 'Blue', askId: item.ask!.askId })
    expect(s.open()).toEqual([])
    expect(s.tell).not.toHaveBeenCalled()
    expect(s.asks.getAnswer('nim', 'ask_1')).toMatchObject({ status: 'answered', answer: 'Anna decided in a conversation with @nim: Blue' })
  })
  it('a passed-on question and the worker\'s own card: on the first, and both go', async () => {
    const s = setup({ conversation: GIVER })
    await s.ask('nim', { taskId: 't1' })
    s.blocked()
    expect(s.open()).toHaveLength(2)
    await s.talks.record('nim', { decision: 'Blue', taskId: 't1', board: 'main' })
    expect(s.calls).toEqual([expect.stringContaining('(ask_1): Anna decided in a conversation with @nim: Blue'), 'ready main/t1'])
    expect(s.open()).toEqual([])
  })
  it('the worker asks something newer: the first one by its id leaves that alone, and the task alone means the newer one', async () => {
    const s = setup({ conversation: GIVER })
    const first = await s.ask('nim', { taskId: 't1' })
    s.blocked('main', { at: first.at + 60, sourceEventId: 9 })
    await s.talks.record('nim', { decision: 'Blue', askId: first.ask!.askId })
    expect(s.calls).toEqual([expect.stringContaining('(ask_1): Anna decided in a conversation with @nim: Blue')])
    expect(s.open()).toEqual(['kanban:main:t1'])

    const t = setup({ conversation: GIVER })
    const older = await t.ask('nim', { taskId: 't1' })
    t.blocked('main', { at: older.at + 60, sourceEventId: 9 })
    await t.talks.record('nim', { decision: 'Delete it', taskId: 't1', board: 'main' })
    expect(t.calls).toEqual([expect.stringContaining('POST main/t1/comments'), 'PATCH main/t1 ready'])
    expect(t.open()).toEqual(['ask:nim:t1'])
  })
  it('the task alone, from a bot that is neither the worker nor the giver: its own question, not the newer one', async () => {
    const s = setup({ conversation: { storedId: 's2', profile: 'milo' } })
    const own = await s.ask('nim', { taskId: 't1' })
    s.blocked('main', { at: own.at + 60, sourceEventId: 9 })
    await s.talks.record('nim', { decision: 'Blue', taskId: 't1' })
    expect(s.calls).toEqual([expect.stringContaining('(ask_1): Anna decided in a conversation with @nim: Blue')])
    expect(s.open()).toEqual(['kanban:main:t1'])
    // The giver, and the worker, still mean the newer one.
    for (const bot of ['milo', 'seo']) {
      const t = setup({ conversation: { storedId: 's2', profile: 'milo' } })
      const ask = await t.ask('nim', { taskId: 't1' })
      t.blocked('main', { at: ask.at + 60, sourceEventId: 9 })
      await t.talks.record(bot, { decision: 'Blue', taskId: 't1' })
      expect(t.open()).toEqual(['ask:nim:t1'])
    }
  })
  it('the bot that asked may, also with no conversation; another one may not', async () => {
    const s = setup({ conversation: GIVER })
    s.blocked()
    for (const bot of ['milo', SHARE]) await expect(s.talks.record(bot, { decision: 'Blue', taskId: 't1' })).rejects.toThrow('This question is not yours.')
    expect(s.calls).toEqual([])
    expect(s.open()).toHaveLength(1)
    await s.talks.record('seo', { decision: 'Blue', taskId: 't1' })
    expect(s.open()).toEqual([])
  })
  it('the same task id on two boards needs the board', async () => {
    const s = setup({ conversation: GIVER })
    s.blocked('main')
    s.blocked('shop')
    await expect(s.talks.record('nim', { decision: 'Blue', taskId: 't1' })).rejects.toThrow('on more than one board')
    expect(s.calls).toEqual([])
    await s.talks.record('nim', { decision: 'Blue', taskId: 't1', board: 'shop' })
    expect(s.open()).toEqual(['kanban:main:t1'])
  })
  it('two bots asked about one task: the caller\'s own, else the ask_id is needed', async () => {
    const s = setup({ conversation: { storedId: 's2', profile: 'milo' } })
    await s.ask('nim', { taskId: 't1' })
    await s.ask('seo', { taskId: 't1' })
    await expect(s.talks.record('milo', { decision: 'Blue', taskId: 't1' })).rejects.toThrow(/ask_id of the right one instead: ask_\d, ask_\d/)
    await s.talks.record('nim', { decision: 'Blue', taskId: 't1' })
    expect(s.open()).toEqual(['ask:seo:t1'])
  })
  it('nothing is open there: a replaced question, a message, a key, an approval', async () => {
    const s = setup({ conversation: GIVER })
    await s.ask('nim')
    await s.ask('nim', { question: 'Better?' })
    await expect(s.talks.record('nim', { decision: 'Blue', askId: 'ask_1' })).rejects.toThrow(NONE)
    for (const over of [{ signal: { type: '2fa', origin: 'https://x.hu' } }, { blockKind: 'capability' }, { kind: 'approval' }] as Partial<InboxItem>[]) {
      s.blocked('main', over)
      await expect(s.talks.record('nim', { decision: 'Blue', taskId: 't1' }), JSON.stringify(over)).rejects.toThrow(NONE)
    }
    expect(s.calls).toEqual([])
    expect(s.open()).toEqual(['ask:nim:nim'])
  })
  it('a question in its 15 minutes with the bot that gave the task is not open yet', async () => {
    const s = setup({ conversation: GIVER })
    const e = { id: 1, task_id: 't1', run_id: null, kind: 'blocked', payload: { reason: 'Which colour?', kind: null, nisso_question: true }, created_at: 1000, board: 'main' }
    await s.store.apply('main', [e], 1, async () => ({ title: 'Invoice export', assignee: 'seo' }))
    expect(s.store.isHeld('kanban:main:t1')).toBe(true)
    for (const bot of ['nim', 'seo']) await expect(s.talks.record(bot, { decision: 'Blue', taskId: 't1', board: 'main' })).rejects.toThrow(NONE)
    expect(s.calls).toEqual([])
    expect(s.store.isHeld('kanban:main:t1')).toBe(true)
    s.clock.t += HOLD_S
    s.store.releaseHeld()
    await s.talks.record('nim', { decision: 'Blue', taskId: 't1', board: 'main' })
    expect(s.calls).toHaveLength(2)
  })
  it('called twice at once, it counts once', async () => {
    const s = setup({ conversation: GIVER })
    s.blocked()
    const r = await Promise.allSettled([s.talks.record('nim', { decision: 'Blue', taskId: 't1' }), s.talks.record('nim', { decision: 'Blue', taskId: 't1' })])
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected'])
    expect(s.calls).toHaveLength(2)
  })
})
