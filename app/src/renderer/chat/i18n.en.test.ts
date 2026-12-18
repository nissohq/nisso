import { createI18n } from '../../shared/i18n'
import { setErrorTranslator, type ErrorT } from '../../shared/i18n/errors'
import { questionText } from '../../shared/question-note.fixture'
import { rowsToMessages } from './model'
import { needOf } from './panel/taskRows'
import { kindOf } from './toolKinds'
import { formatTurnDuration, stepCount } from './turnFormat'

// The suite runs in Hungarian; this file reads the chat helpers under English.
const en = createI18n('en', { react: false })
const t: ErrorT = (k, o) => en.t(k, o) as string

beforeAll(() => setErrorTranslator(t))
afterAll(() => {
  setErrorTranslator(null)
  createI18n('hu')
})

test('turn footer and tool labels read in English', () => {
  expect(formatTurnDuration(75_000)).toBe('1m 15s')
  expect(stepCount(1)).toBe('1 step')
  expect(stepCount(3)).toBe('3 steps')
  expect(kindOf('web_search').label).toBe('Searching')
  expect(kindOf('mcp_github_list').label).toBe('github tool')
})

test('task rows read in English', () => {
  const task = { id: 't1', board: 'b', title: 'x', status: 'review', assignee: null, priority: null } as never
  expect(needOf(task)?.text).toBe('Your turn: review it')
})

test("a bot's question about a task reads in the app's language, whatever it holds", () => {
  const line = () => rowsToMessages([{ id: 1, role: 'user', content: questionText('iro', '{{who}}', 'A & <b>? $t(chat.failed)'), tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }])
  expect(line()).toMatchObject([{ role: 'system', parts: [{ type: 'text', text: '@iro asks about the task “{{who}}”: A & <b>? $t(chat.failed)' }] }])
  const hu = createI18n('hu', { react: false })
  setErrorTranslator((k, o) => hu.t(k, o) as string)
  expect(line()).toMatchObject([{ parts: [{ text: hu.t('chat.notice.question', { who: 'iro', title: '{{who}}', question: 'A & <b>? $t(chat.failed)' }) }] }])
  expect(line()).not.toMatchObject([{ parts: [{ text: expect.stringContaining('asks about') }] }])
  setErrorTranslator(t)
})
