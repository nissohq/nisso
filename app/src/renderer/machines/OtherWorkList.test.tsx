// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { OtherMachine } from '../../shared/machines-inbox'
import { PaneHostProvider } from '../shell/PaneHost'
import { OtherWorkList } from './OtherWorkList'

afterEach(cleanup)

const machine: OtherMachine = {
  id: 'v1', kind: 'vps', items: [], names: { anna: 'Anna' },
  work: { sessions: [1, 2, 3, 4].map((n) => ({ id: `s${n}`, profile: n === 4 ? 'bela' : 'anna', title: `Talk ${n}`, at: 1 })), tasks: [{ board: 'b', id: 't1', title: 'Report', status: 'running', assignee: 'anna' }] }
}
const show = (ui: React.ReactNode, others: OtherMachine[] = [machine]) => {
  ;(window as unknown as { nisso: unknown }).nisso = { othersInbox: async () => others, onOthersInbox: () => () => undefined }
  const openItem = vi.fn()
  render(<PaneHostProvider value={{ openItem, open: vi.fn(), openTask: vi.fn(), close: vi.fn(), selectedKey: null } as never}>{ui}</PaneHostProvider>)
  return openItem
}

it("lists the other machine's tasks under its name; a click opens the task there", async () => {
  const openItem = show(<OtherWorkList of="tasks" />)
  fireEvent.click(await screen.findByRole('button', { name: /Report.*Anna/ }))
  expect(openItem).toHaveBeenCalledWith('@v1|open-task:b/t1')
  expect(screen.getByRole('region').getAttribute('aria-label')).toMatch(/VPS/)
})

it('shows three conversations, then all; only those of the chosen bot', async () => {
  show(<OtherWorkList of="sessions" />)
  await screen.findByText('Talk 1')
  expect(screen.queryByText('Talk 4')).toBeNull()
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  expect(screen.getByText('Talk 4')).toBeTruthy()
  cleanup()
  show(<OtherWorkList of="sessions" bot="bela" />)
  expect(await screen.findByText('Talk 4')).toBeTruthy()
  expect(screen.queryByText('Talk 1')).toBeNull()
})
