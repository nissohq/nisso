import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { StrandedTasks } from './StrandedTasks'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

const tasks = [
  { id: 't_1', board: 'products', title: 'Keyword pack', assignee: 'sage' },
  { id: 't_2', board: 'clients', title: 'Weekly report', assignee: null }
]
const nameOf = (p: string) => ({ sage: 'Sage', basil: 'Basil' })[p] ?? ''

let updateTask: ReturnType<typeof vi.fn>
beforeEach(() => {
  updateTask = vi.fn(async () => ({}))
  ;(window as unknown as { nisso: unknown }).nisso = { updateTask, assignees: vi.fn(async () => ['sage', 'basil']) }
})

describe('StrandedTasks', () => {
  it('lists every task with its bot and board', () => {
    render(<StrandedTasks tasks={tasks} nameOf={nameOf} />)
    expect(screen.getByText('Keyword pack')).toBeInTheDocument()
    expect(screen.getByText('Sage · products')).toBeInTheDocument()
    expect(screen.getByText('no owner · clients')).toBeInTheDocument()
  })

  it('opens a task in the pane', () => {
    const host = { openTask: vi.fn() } as unknown as PaneHost
    render(<PaneHostProvider value={host}><StrandedTasks tasks={tasks} nameOf={nameOf} /></PaneHostProvider>)
    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[0])
    expect(host.openTask).toHaveBeenCalledWith('products', 't_1')
  })

  it('lets a task go after a confirmation', async () => {
    render(<StrandedTasks tasks={tasks} nameOf={nameOf} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Let go' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Yes, let go' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('products', 't_1', { status: 'archived' }))
    expect(await screen.findByText('Let go', { selector: ':not(button)' })).toBeInTheDocument()
  })

  it('hands a task to another bot on its board', async () => {
    render(<StrandedTasks tasks={tasks} nameOf={nameOf} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Hand over' })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Basil' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('products', 't_1', { assignee: 'basil' }))
    expect(await screen.findByText('Handed over to Basil')).toBeInTheDocument()
    // the current assignee is not offered
    expect(screen.queryByRole('button', { name: 'Sage' })).toBeNull()
  })

  it('shows a refusal on the row', async () => {
    updateTask.mockRejectedValueOnce(new Error('Could not'))
    render(<StrandedTasks tasks={tasks} nameOf={nameOf} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Let go' })[1])
    fireEvent.click(screen.getByRole('button', { name: 'Yes, let go' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not')
  })
})
