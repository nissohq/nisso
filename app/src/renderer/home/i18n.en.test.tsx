import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import { Board } from '../kanban/Board'
import { I18nProvider } from '../i18n/I18nProvider'
import { needOf, shortStamp, whenText } from '../tasks/taskMeta'
import { InboxList } from './InboxList'
import { awayLine, collapsedLine } from './brief'

// The suite runs in Hungarian; this file renders the Task 6 areas (home, kanban, tasks) under English.
afterAll(() => {
  createI18n('hu')
})

function inEnglish(node: React.ReactNode) {
  return render(<I18nProvider lang="en">{node}</I18nProvider>)
}

test('the inbox list shows its English copy', () => {
  inEnglish(<InboxList items={[]} selectedKey={null} onSelect={() => {}} />)
  expect(screen.getByText('Nothing to do.')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: /For you/ })).toBeInTheDocument()
  expect(screen.getByPlaceholderText('Search Needs you')).toBeInTheDocument()
})

test('kanban column headers are English', () => {
  inEnglish(<Board columns={[{ name: 'review', tasks: [] }, { name: 'todo', tasks: [] }]} onOpen={() => {}} />)
  expect(screen.getByText('In review')).toBeInTheDocument()
  expect(screen.getByText('To do')).toBeInTheDocument()
})

test('pure helpers translate with the passed t and pick English plurals', () => {
  const t = createI18n('en', { react: false }).t.bind(createI18n('en', { react: false }))
  expect(collapsedLine(0, null, t)).toBe('Nothing needs you')
  expect(collapsedLine(3, { ok: 0, failed: 1, live: 0, upcoming: 0, failing: [] }, t)).toBe('3 waiting for you · 1 routine failed')
  expect(awayLine({ newTodo: 1, newInfo: 2, closed: 0 }, t)).toBe('While you were away: 1 new to-do, 2 updates')
  const card = { id: 't', title: 'x', assignee: null, status: 'running', comment_count: 0, latest_summary: null, board: 'b', started_at: 1_800_000_000 - 300 }
  expect(whenText(card, 1_800_000_000 * 1000, t, 'en')).toBe('started 5 min ago')
  expect(needOf({ ...card, status: 'review' }, t)?.text).toBe('Needs you: review the result')
  expect(shortStamp(new Date(2026, 11, 9, 9, 2).getTime() / 1000, new Date(2026, 11, 9, 12, 0).getTime(), t, 'en')).toBe('today 9:02 AM')
})
