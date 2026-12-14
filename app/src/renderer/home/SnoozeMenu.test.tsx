import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import { SnoozeMenu } from './SnoozeMenu'

const item = (key: string): InboxItem => ({ key, kind: 'approval', title: key, who: 'x', at: 1 })

test('opening one Snooze menu closes the other; outside click and Escape close it', () => {
  render(
    <div>
      <SnoozeMenu item={item('a')} />
      <SnoozeMenu item={item('b')} />
      <p>outside</p>
    </div>
  )
  const [a, b] = screen.getAllByRole('button', { name: 'Snooze' })
  fireEvent.click(a)
  expect(screen.getAllByRole('group', { name: 'Snooze' })).toHaveLength(1)
  fireEvent.click(b)
  expect(screen.getAllByRole('group', { name: 'Snooze' })).toHaveLength(1)
  expect(a).toHaveAttribute('aria-expanded', 'false')
  expect(b).toHaveAttribute('aria-expanded', 'true')
  fireEvent.mouseDown(screen.getByText('outside'))
  expect(screen.queryByRole('group', { name: 'Snooze' })).toBeNull()
  fireEvent.click(a)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('group', { name: 'Snooze' })).toBeNull()
})
