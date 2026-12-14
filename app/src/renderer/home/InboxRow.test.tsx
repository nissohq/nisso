import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import { InboxRow } from './InboxRow'

const base: InboxItem = { key: 'kanban:main:t1', kind: 'ask', title: 'T', who: 'alfa', board: 'main', taskId: 't1', at: 1000, firstAt: 1000,
  ask: { askId: 'a', question: 'May I send it out?', expectsAnswer: true, profile: 'alfa', options: [{ label: 'Yes', recommended: true }, { label: 'No' }] } }
const nameOf = (n: string) => (n === 'alfa' ? 'Alfa Bot' : n)
const renderRow = (item: InboxItem, variant: 'list' | 'compact' | 'mobile' = 'list', mode: 'todo' | 'snoozed' | 'info' | 'done' = 'todo', onOpen = vi.fn()) => {
  window.nisso = { botAvatar: vi.fn(async () => null), markRead: vi.fn(async () => {}), inboxSnooze: vi.fn(async () => {}) } as never
  render(<ul><InboxRow item={item} variant={variant} mode={mode} nameOf={nameOf} onOpen={onOpen} /></ul>)
  return onOpen
}

test('renders reason, sender, subject and choices of an ask', () => {
  renderRow(base)
  expect(screen.getByText('Asks you')).toBeInTheDocument()
  expect(screen.getByText('Alfa Bot')).toBeInTheDocument()
  expect(screen.getByText('May I send it out?')).toBeInTheDocument()
  expect(screen.getByText('Yes (recommended) / No')).toBeInTheDocument()
})

test('a cron item shows "Scheduled job" and no image', () => {
  renderRow({ key: 'cron:j:1', kind: 'cron', title: 'Daily', who: 'cron', at: 1000, summary: 'OK' }, 'list', 'info')
  expect(screen.getAllByText(/Scheduled job/).length).toBeGreaterThan(0)
  expect(screen.queryByRole('img')).toBeNull()
  expect(document.querySelector('.ir-av-sys')).not.toBeNull()
})

test('click opens, Cmd+click opens a new column', async () => {
  const onOpen = renderRow(base)
  const main = screen.getByRole('button', { name: /Asks you/ })
  await userEvent.click(main)
  expect(onOpen).toHaveBeenLastCalledWith('kanban:main:t1')
  fireEvent.click(main, { metaKey: true })
  expect(onOpen).toHaveBeenLastCalledWith('kanban:main:t1', { newColumn: true })
})

test('a to-do row has no inline textbox', () => {
  renderRow(base)
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('an info row has a Done button that marks it read', async () => {
  renderRow({ ...base, kind: 'done', ask: undefined }, 'list', 'info')
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(window.nisso.markRead).toHaveBeenCalledWith('kanban:main:t1')
})

test('the compact variant has no quick actions', () => {
  renderRow(base, 'compact')
  expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull()
})

test('a list row reads like a mail: sender and time on top, the task title as subject, the message as preview', () => {
  const at = Math.floor(Date.now() / 1000) - 5 * 60
  renderRow({ key: 'kanban:main:t2', kind: 'approval', title: 'PeldaCeg W49', who: 'alfa', board: 'main', taskId: 't2', at, firstAt: at, summary: 'Two **articles** are done.' })
  const row = screen.getByRole('button', { name: /PeldaCeg W49/ })
  const top = row.querySelector('.ir-top') as HTMLElement
  expect(top).toHaveTextContent('Alfa Bot')
  expect(top).toHaveTextContent('Waiting for your approval')
  expect(top).toHaveTextContent('5 min ago')
  expect(row.querySelector('.ir-subject')).toHaveTextContent('PeldaCeg W49')
  expect(row.querySelector('.ir-preview')).toHaveTextContent('Two articles are done.')
  expect(row.closest('li')).toHaveClass('ir-unread')
})

test('a row whose title is only the task id falls back to its message, never a kind label', () => {
  renderRow({ key: 'stuck:main:t_9', kind: 'stuck', title: 't_9', who: 'alfa', board: 'main', taskId: 't_9', at: 1000, stuck: { kind: 'stale_running', severity: 'error', detail: 'No sign of life', status: 'running', more: 0 } })
  const subject = document.querySelector('.ir-subject') as HTMLElement
  expect(subject).not.toHaveTextContent('t_9')
  expect(subject).not.toHaveTextContent('Stuck task')
  expect(subject).toHaveTextContent('Stuck run: no heartbeat')
})

test('done rows are read (no unread dot), and closed ones say how they ended', () => {
  renderRow({ ...base, closed: { at: 1000, reason: 'answered' } }, 'list', 'done')
  expect(document.querySelector('.ir')).not.toHaveClass('ir-unread')
  expect(screen.getByText('You answered')).toBeInTheDocument()
})

test('a review a bot asked another bot for says on whose behalf', () => {
  renderRow({ key: 'kanban:main:t2', kind: 'approval', title: 'Ad', who: 'alfa', board: 'main', taskId: 't2', at: 1000, createdBy: 'default' })
  expect(screen.getByText(/on behalf of default/)).toBeInTheDocument()
})
