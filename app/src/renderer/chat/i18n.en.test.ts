import { createI18n } from '../../shared/i18n'
import { setErrorTranslator, type ErrorT } from '../../shared/i18n/errors'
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
