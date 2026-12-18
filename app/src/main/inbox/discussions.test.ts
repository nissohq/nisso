// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem } from '../../shared/inbox'
import type { TaskDetail } from '../../shared/home'
import type { OpenedSession } from '../../shared/chat'
import { NOT_FOUND } from '../chat/service'
import { DiscussionService, discussionSubject, taskSeed } from './discussions'
import { IDENTITY } from '../../shared/identity'

const dirs: string[] = []
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'discussions-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  vi.useRealTimers()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const detail = (over: Partial<TaskDetail['task']> = {}): TaskDetail => ({
  task: { id: 't_42', title: 'Invoice export', status: 'blocked', body: 'Export the invoices to CSV.', assignee: 'nim', ...over },
  comments: Array.from({ length: 7 }, (_, i) => ({ id: i + 1, task_id: 't_42', author: i % 2 ? 'nim' : 'owner', body: `comment ${i + 1}`, created_at: 1000 + i })),
  attachments: [],
  events: [{ id: 1, kind: 'blocked', payload: { reason: 'The tax office API key is missing.' }, created_at: 1500 }],
  runs: [{ id: 9, status: 'done', summary: 'I wrote the export, the key is missing.', ended_at: 1400 }]
})

const taskItem: InboxItem = { key: 'kanban:main:t_42', kind: 'blocked', title: 'Invoice export', who: 'sage', board: 'main', taskId: 't_42', at: 1 }
const chatItem: InboxItem = { key: 'chat:s9:req1', kind: 'chat-approval', title: 'Approval', who: 'milo', sessionId: 's9', at: 1 }

function fakeChat() {
  let n = 0
  const opened = (storedId: string, profile: string): OpenedSession => ({
    storedId, profile, title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: []
  })
  return {
    create: vi.fn(async (profile: string, _title?: string) => opened(`new${++n}`, profile)),
    submit: vi.fn(async (_id: string, _text: string) => ({ status: 'streaming' })),
    open: vi.fn(async (id: string, profile: string) => opened(id, profile)),
    close: vi.fn((_id: string) => undefined)
  }
}

function mk(over: { chat?: ReturnType<typeof fakeChat>; userData?: string } = {}) {
  const chat = over.chat ?? fakeChat()
  const userData = over.userData ?? tmpDir()
  const taskDetail = vi.fn(async (_b: string, _id: string) => detail())
  const svc = new DiscussionService({ chat, taskDetail, userData, now: () => 1_760_000_000_000 })
  return { chat, svc, userData, taskDetail }
}

describe('discussionSubject', () => {
  it('maps kanban items, null for chat approvals', () => {
    expect(discussionSubject(taskItem)).toBe('task:main:t_42')
    expect(discussionSubject({ ...taskItem, key: 'stuck:main:t_42', kind: 'stuck' })).toBe('task:main:t_42')
    expect(discussionSubject(chatItem)).toBeNull()
    expect(discussionSubject({ key: 'cron:j:r', kind: 'cron', title: 'x', who: 'cron', at: 1 })).toBeNull()
  })
})

describe('ask discussions', () => {
  const askItem = (ask: Partial<NonNullable<InboxItem['ask']>> = {}): InboxItem => ({
    key: 'ask:nim:nim', kind: 'ask', title: 'Which colour?', who: 'nim', at: 1,
    ask: { askId: 'a1', question: 'Which colour should I use?', expectsAnswer: true, profile: 'nim', ...ask }
  })

  it('an ask without a task opens a chat in the bot\'s profile with the question', async () => {
    const { svc, chat } = mk()
    const ref = await svc.open(askItem())
    expect(ref.profile).toBe('nim')
    expect(chat.create).toHaveBeenCalledWith('nim', 'Discussing: Which colour?')
    expect(chat.submit).toHaveBeenCalledWith(ref.storedId, 'Anna would like to talk with you about your question.\n\nYour question: Which colour should I use?\n\nThis may be a question back and not a decision: answer it, and do not move the task. ' +
      'Once the decision is clear, say in one sentence what you understood, then call record_owner_answer with ask_id "a1" and decision "<what they decided>".\n\nRespond to Anna in English.')
  })

  it('an ask about a task uses the task seed', async () => {
    const { svc, chat, taskDetail } = mk()
    await svc.open(askItem({ taskId: 't_42', board: 'main' }))
    expect(taskDetail).toHaveBeenCalledWith('main', 't_42')
    expect(chat.submit.mock.calls[0][1]).toContain(`[${IDENTITY.productName} – discussion]`)
  })

  it('a question of a task: the bot records the decision and gets no command to move the task; the other kinds keep theirs', async () => {
    const seedOf = async (item: InboxItem) => {
      const { svc, chat } = mk()
      await svc.open(item)
      return chat.submit.mock.calls[0][1]
    }
    for (const [item, ids] of [[askItem({ taskId: 't_42', board: 'main' }), 'ask_id "a1"'], [{ ...taskItem, summary: 'Which key?' }, 'task_id "t_42", board "main"']] as const) {
      const seed = await seedOf(item)
      expect(seed).toContain(`then call record_owner_answer with ${ids} and decision "<what they decided>".`)
      expect(seed).toContain('hermes kanban --board main show t_42')
      expect(seed).toContain('hermes kanban --board main log t_42 --tail 20000')
      expect(seed).not.toMatch(/--board main (comment|unblock)/)
      expect(seed).toContain('In your first reply, briefly sum up')
    }
    for (const over of [{ kind: 'approval' }, { kind: 'failed' }, { kind: 'stuck', key: 'stuck:main:t_42' }, { blockKind: 'capability' }] as Partial<InboxItem>[]) {
      const seed = await seedOf({ ...taskItem, ...over })
      expect(seed).toContain('hermes kanban --board main unblock t_42')
      expect(seed).not.toContain('record_owner_answer')
    }
  })

  it('an unknown-profile ask cannot be discussed', async () => {
    const { svc, chat } = mk()
    await expect(svc.open(askItem({ profile: 'unknown' }))).rejects.toThrow('⟦inbox.unknownBot⟧{}')
    expect(chat.create).not.toHaveBeenCalled()
  })
})

describe('taskSeed', () => {
  it('carries the task context, the decision commands and the "discuss only" rule', () => {
    const s = taskSeed(detail(), 'main')
    expect(s.split('\n')[0]).toBe(`[${IDENTITY.productName} – discussion]`)
    expect(s).toContain('t_42')
    expect(s).toContain('main')
    expect(s).toContain('Invoice export')
    expect(s).toContain('The tax office API key is missing.')
    expect(s).toContain('I wrote the export, the key is missing.')
    expect(s).toContain('hermes kanban --board main comment t_42 "<decision>"')
    expect(s).toContain('hermes kanban --board main unblock t_42')
    expect(s).toContain('do not do the task here')
    expect(s).toMatch(/must not contain a double quote/)
    // last 5 comments only
    expect(s).toContain('comment 7')
    expect(s).toContain('comment 3')
    expect(s).not.toContain('comment 2')
  })

  it('trims a long body', () => {
    const s = taskSeed(detail({ body: 'x'.repeat(5000) }), 'main')
    expect(s).not.toContain('x'.repeat(2001))
    expect(s).toContain('x'.repeat(2000))
  })

  it('shows the last failure when there is no block reason', () => {
    const d = { ...detail({ status: 'ready', last_failure_error: 'Timeout to the tax office.' }), events: [] }
    expect(taskSeed(d, 'main')).toContain('Timeout to the tax office.')
  })
})

describe('DiscussionService', () => {
  it('first open creates with the assignee, submits the seed once and writes the store', async () => {
    const { chat, svc, userData } = mk()
    const r = await svc.open(taskItem)
    expect(r).toEqual({ storedId: 'new1', profile: 'nim' })
    expect(chat.create).toHaveBeenCalledTimes(1)
    expect(chat.create).toHaveBeenCalledWith('nim', 'Discussing: Invoice export')
    expect(chat.submit).toHaveBeenCalledTimes(1)
    expect(chat.submit.mock.calls[0][0]).toBe('new1')
    expect(chat.submit.mock.calls[0][1]).toContain(`[${IDENTITY.productName} – discussion]`)
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'discussions.json'), 'utf8'))
    expect(saved['task:main:t_42']).toEqual({ storedId: 'new1', profile: 'nim', createdAt: 1_760_000_000_000 })
  })

  it('falls back to item.who when the task has no assignee', async () => {
    const { svc, taskDetail } = mk()
    taskDetail.mockResolvedValueOnce(detail({ assignee: null }))
    expect((await svc.open(taskItem)).profile).toBe('sage')
  })

  it('does not close the seeded session at once (the reply is still streaming); it hands it off later', async () => {
    vi.useFakeTimers()
    const { chat, svc } = mk()
    await svc.open(taskItem)
    expect(chat.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(chat.close).toHaveBeenCalledWith('new1')
  })

  it('a second open reuses the stored session without creating', async () => {
    const userData = tmpDir()
    const first = mk({ userData })
    await first.svc.open(taskItem)
    const second = mk({ userData })
    const r = await second.svc.open(taskItem)
    expect(r).toEqual({ storedId: 'new1', profile: 'nim' })
    expect(second.chat.create).not.toHaveBeenCalled()
    expect(second.chat.submit).not.toHaveBeenCalled()
    expect(second.chat.open).toHaveBeenCalledWith('new1', 'nim')
    expect(second.chat.close).toHaveBeenCalledWith('new1')
  })

  it('a stored session that no longer opens gets a fresh one', async () => {
    const userData = tmpDir()
    await mk({ userData }).svc.open(taskItem)
    const chat = fakeChat()
    chat.open.mockRejectedValueOnce(new Error(NOT_FOUND))
    const { svc } = mk({ chat, userData })
    const r = await svc.open(taskItem)
    expect(chat.create).toHaveBeenCalledTimes(1)
    expect(chat.close).not.toHaveBeenCalledWith('new1')
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'discussions.json'), 'utf8'))
    expect(saved['task:main:t_42'].storedId).toBe(r.storedId)
  })

  it('a transient open failure rethrows and keeps the mapping', async () => {
    const userData = tmpDir()
    await mk({ userData }).svc.open(taskItem)
    const chat = fakeChat()
    chat.open.mockRejectedValueOnce(new Error('⟦chat.unavailable⟧{}'))
    const { svc } = mk({ chat, userData })
    await expect(svc.open(taskItem)).rejects.toThrow('⟦chat.unavailable⟧{}')
    expect(chat.create).not.toHaveBeenCalled()
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'discussions.json'), 'utf8'))
    expect(saved['task:main:t_42'].storedId).toBe('new1')
  })

  it('two concurrent opens make one create', async () => {
    const { chat, svc } = mk()
    const [a, b] = await Promise.all([svc.open(taskItem), svc.open(taskItem)])
    expect(a).toEqual(b)
    expect(chat.create).toHaveBeenCalledTimes(1)
    expect(chat.submit).toHaveBeenCalledTimes(1)
  })

  it('a chat approval returns its own session without creating anything', async () => {
    const { chat, svc } = mk()
    expect(await svc.open(chatItem)).toEqual({ storedId: 's9', profile: 'milo' })
    expect(chat.create).not.toHaveBeenCalled()
    expect(chat.open).not.toHaveBeenCalled()
  })

  it('a failed seed submit closes the new session and saves nothing', async () => {
    const chat = fakeChat()
    chat.submit.mockRejectedValueOnce(new Error('nope'))
    const { svc, userData } = mk({ chat })
    await expect(svc.open(taskItem)).rejects.toThrow('nope')
    expect(chat.close).toHaveBeenCalledWith('new1')
    expect(fs.existsSync(path.join(userData, 'discussions.json'))).toBe(false)
  })

  it('a new session that another process has is an error, closed, and not saved', async () => {
    const chat = fakeChat()
    chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    const { svc, userData } = mk({ chat })
    await expect(svc.open(taskItem)).rejects.toThrow('⟦chat.sessionNotOwned⟧')
    expect(chat.close).toHaveBeenCalledWith('new1')
    expect(fs.existsSync(path.join(userData, 'discussions.json'))).toBe(false)
  })

  it('start while an open runs makes nothing and says so; an open while a start runs gets its conversation', async () => {
    const first = { text: 'Why?', attachments: [] }
    const a = mk()
    const [opened, none] = await Promise.all([a.svc.open(taskItem), a.svc.start(taskItem, first)])
    expect([opened.storedId, none]).toEqual(['new1', null])
    expect(a.chat.create).toHaveBeenCalledTimes(1)
    const b = mk()
    const [started, same] = await Promise.all([b.svc.start(taskItem, first), b.svc.open(taskItem)])
    expect(same).toEqual(started)
    expect(b.chat.create).toHaveBeenCalledTimes(1)
  })

  it('rejects items without a subject', async () => {
    const { svc } = mk()
    await expect(svc.open({ key: 'cron:j:r', kind: 'cron', title: 'x', who: 'cron', at: 1 })).rejects.toThrow()
  })
})

describe('discussions without a task of their own', () => {
  const stranded: InboxItem = {
    key: 'stuck:system:stranded', kind: 'stuck', title: '2 task is not starting', who: 'default', at: 50, firstAt: 40,
    stuck: {
      kind: 'stranded_in_ready', severity: 'error', detail: '', status: 'ready', more: 0,
      tasks: [
        { id: 't_1', board: 'products', title: 'Keyword pack', assignee: 'sage' },
        { id: 't_2', board: 'clients', title: 'Weekly report', assignee: null }
      ]
    }
  }
  const cronFail: InboxItem = { key: 'cron:j9:r3', kind: 'failed', title: 'Daily report', who: 'cron', jobId: 'j9', runId: 'r3', cronProfile: 'basil', summary: 'Timeout at the source', escalated: true, at: 1 }

  it('the folded dispatcher item opens a talk with the engine, listing every task', async () => {
    const { chat, svc, taskDetail } = mk()
    expect(await svc.open(stranded)).toEqual({ storedId: 'new1', profile: 'default' })
    expect(taskDetail).not.toHaveBeenCalled()
    const seed = chat.submit.mock.calls[0][1]
    expect(seed).toContain('products · t_1 · sage · Keyword pack')
    expect(seed).toContain('clients · t_2 · no assignee · Weekly report')
    expect(seed).toContain('Do not change any setting')
  })

  it('a failed cron run opens a talk with the job\'s bot', async () => {
    const { chat, svc } = mk()
    expect(await svc.open(cronFail)).toEqual({ storedId: 'new1', profile: 'basil' })
    const seed = chat.submit.mock.calls[0][1]
    expect(seed).toContain('Daily report (j9)')
    expect(seed).toContain('Timeout at the source')
    expect(seed).toContain('the last two runs also failed')
  })
})
