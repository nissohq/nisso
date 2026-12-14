import { describe, expect, test } from 'vitest'
import type { TaskDetail } from './home'
import { linkifyPaths, onBehalfOf, taskThread } from './taskThread'
import { APP_NAMES } from './coexist'
import { SIGNAL_FENCE } from './signals'

const detail = (o: Omit<Partial<TaskDetail>, 'task'> & { task?: Partial<TaskDetail['task']> } = {}): TaskDetail => ({
  comments: [],
  attachments: [],
  events: [],
  runs: [],
  ...o,
  task: { id: 't1', title: 'Task', status: 'review', assignee: 'bid', created_by: 'default', created_at: 100, body: 'Do it.', ...(o.task ?? {}) }
} as TaskDetail)

describe('taskThread', () => {
  test('the brief is the task body with its creator', () => {
    const t = taskThread(detail())
    expect(t.brief).toEqual({ id: 'brief', author: 'default', at: 100, text: 'Do it.', mine: false })
  })
  test('a person-made task\'s brief is the user\'s', () => {
    expect(taskThread(detail({ task: { created_by: 'dashboard' } })).brief?.mine).toBe(true)
  })
  test('runs with a summary, comments and block reasons merge in time order', () => {
    const t = taskThread(
      detail({
        runs: [
          { id: 1, profile: 'bid', outcome: 'reclaimed', summary: null, started_at: 110 },
          { id: 2, profile: 'bid', outcome: 'review_requested', summary: 'Uploaded, paused.', started_at: 120, ended_at: 130 }
        ],
        comments: [
          { id: 1, task_id: 't1', author: 'default', body: 'Upload only!', created_at: 115 },
          { id: 2, task_id: 't1', author: APP_NAMES.commentAuthor, body: 'Go ahead.', created_at: 140 }
        ],
        events: [{ id: 9, kind: 'blocked', created_at: 125, payload: { reason: 'Which account?' } }]
      })
    )
    expect(t.messages.map((m) => [m.author, m.text, m.label ?? null, m.mine])).toEqual([
      ['default', 'Upload only!', null, false],
      ['bid', 'Which account?', 'Question', false],
      ['bid', 'Uploaded, paused.', 'Asked for approval', false],
      [APP_NAMES.commentAuthor, 'Go ahead.', null, true]
    ])
  })
  test('the same text shows once (a block reason echoed as a comment)', () => {
    const t = taskThread(
      detail({
        events: [{ id: 9, kind: 'blocked', created_at: 125, payload: { reason: 'Which account?' } }],
        comments: [{ id: 1, task_id: 't1', author: 'bid', body: ' Which account?', created_at: 126 }]
      })
    )
    expect(t.messages).toHaveLength(1)
  })
  test('a creation gate and an empty body add nothing', () => {
    const t = taskThread(detail({ task: { body: '  ' }, events: [{ id: 1, kind: 'blocked', created_at: 101, payload: { reason: 'initial_status' } }] }))
    expect(t.brief).toBeNull()
    expect(t.messages).toEqual([])
  })
  test('without runs the latest summary and the result still show', () => {
    const t = taskThread(detail({ task: { latest_summary: 'The report is done.', result: 'r.md', completed_at: 150 } }))
    expect(t.messages.map((m) => [m.author, m.text])).toEqual([['bid', 'The report is done.'], ['bid', 'r.md']])
  })
  test('a run summary is not repeated by the latest summary', () => {
    const t = taskThread(detail({ task: { latest_summary: 'Done.' }, runs: [{ id: 1, profile: 'bid', outcome: 'completed', summary: 'Done.', started_at: 120 }] }))
    expect(t.messages).toHaveLength(1)
  })
  test('a crashed run shows its error', () => {
    const t = taskThread(detail({ runs: [{ id: 3, profile: 'bid', outcome: 'crashed', error: 'Timeout', started_at: 120 }] }))
    expect(t.messages[0]).toMatchObject({ text: 'Timeout', label: 'Error' })
  })
  test('the signal block of a block reason is stripped', () => {
    const reason = 'Kell egy key.\n\n```' + SIGNAL_FENCE + '\n{"type":"secret","name":"X"}\n```'
    const t = taskThread(detail({ events: [{ id: 9, kind: 'blocked', created_at: 125, payload: { reason } }] }))
    expect(t.messages[0].text).toBe('Kell egy key.')
  })
})

describe('linkifyPaths', () => {
  test('bare home paths become inline code (the pane opens them)', () => {
    expect(linkifyPaths('File: ~/Documents/a/b.md, done.')).toBe('File: `~/Documents/a/b.md`, done.')
    expect(linkifyPaths('Report: /Users/x/ppc/r.md (raw)')).toBe('Report: `/Users/x/ppc/r.md` (raw)')
  })
  test('code spans and fences stay as they are', () => {
    expect(linkifyPaths('already `~/a/b.md` code')).toBe('already `~/a/b.md` code')
    expect(linkifyPaths('```\n~/a/b.md\n```')).toBe('```\n~/a/b.md\n```')
  })
  test('folders and unknown extensions are left alone', () => {
    expect(linkifyPaths('folder: ~/Documents/a/ and ~/x/y.zzz')).toBe('folder: ~/Documents/a/ and ~/x/y.zzz')
  })
})

describe('onBehalfOf', () => {
  const nameOf = (p: string) => (p === 'default' ? 'Nisso' : p)
  test('a bot-made task names the bot that asked', () => {
    expect(onBehalfOf({ who: 'basil', createdBy: 'default' }, nameOf)).toBe('on behalf of Nisso')
  })
  test('nothing for the user\'s own task or a bot\'s task to itself', () => {
    expect(onBehalfOf({ who: 'basil', createdBy: 'user' }, nameOf)).toBeNull()
    expect(onBehalfOf({ who: 'basil', createdBy: 'basil' }, nameOf)).toBeNull()
    expect(onBehalfOf({ who: 'basil' }, nameOf)).toBeNull()
  })
})
