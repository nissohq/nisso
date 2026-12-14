import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportBanner, ImportProgress } from './ImportProgress'
import { ImportHost } from './ImportHost'
import { openImport, resetImportStore } from './importStore'
import { CLAW, IDLE, mockImportApi, OLD, resultOf, stateOf } from './testApi'

beforeEach(() => {
  localStorage.clear()
  resetImportStore()
})

it('shows the phase, the agent by name and how far it is', async () => {
  mockImportApi({ state: stateOf() })
  render(<ImportProgress />)
  expect(await screen.findByText('Bringing over conversations: Office Anna')).toBeInTheDocument()
  expect(screen.getByText('12 / 48')).toBeInTheDocument()
  expect(screen.getByRole('progressbar', { name: 'Import' })).toHaveAttribute('aria-valuenow', '25')
  // Announced politely, and not at every piece.
  const status = screen.getByRole('status')
  expect(status).toHaveTextContent('Bringing over conversations')
  expect(status).not.toHaveTextContent('12')
})

it('a count that is not known yet is not shown as zero', async () => {
  mockImportApi({ state: stateOf({ done: 0, total: 0 }) })
  render(<ImportProgress />)
  expect(await screen.findByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  expect(screen.queryByText('0 / 0')).toBeNull()
})

it.each([
  ['importer.engineAway', /The engine is not available/],
  ['importer.moving', /is being moved/],
  ['importer.memoryNotReady', /memory is still being set up/],
  ['importer.diskFull', /Free up some/],
  ['importer.engineMissing', /The engine is not ready yet/],
  ['importer.memoriesFailed', /Some memories/],
  ['importer.conversationsFailed', /Some conversations/],
  ['importer.brandNew', /^A short break/],
  [null, /^A short break/]
])('a waiting run says why, and that it goes on by itself (%s)', async (waitingFor, why) => {
  mockImportApi({ state: stateOf({ status: 'waiting', waitingFor }) })
  render(<ImportProgress />)
  const text = await screen.findByText(why)
  expect(text.textContent).toMatch(/goes on by itself/)
  expect(text.textContent).not.toMatch(/[Tt]ry again|importer/)
  expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
})

it('Stop asks first, says that what came stays, and then stops', async () => {
  const m = mockImportApi({ state: stateOf() })
  render(<ImportProgress />)
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(screen.getByText(/What already came over stays/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(m.api.importCancel).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(m.api.importCancel).toHaveBeenCalledTimes(1)
  expect(await screen.findByText(/You stopped the import/)).toBeInTheDocument()
})

it('Escape answers the question only, and the focus comes back to Stop', async () => {
  const m = mockImportApi({ state: stateOf() })
  render(<ImportHost />)
  act(() => openImport('result'))
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus()
  expect(m.api.importCancel).not.toHaveBeenCalled()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('a Stop that failed says so and can be tried again', async () => {
  const m = mockImportApi({ state: stateOf() })
  m.api.importCancel.mockRejectedValue(new Error('x'))
  render(<ImportProgress />)
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('It could not be stopped')
  expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
})

describe('the line of the app', () => {
  const mount = () =>
    render(
      <>
        <ImportBanner />
        <ImportHost />
      </>
    )

  it('is not there without a run, nor for one that ended before', async () => {
    const m = mockImportApi({ state: { ...IDLE, status: 'done', result: resultOf({}) } })
    mount()
    await waitFor(() => expect(m.api.importState).toHaveBeenCalled())
    expect(screen.queryByText(/import/i)).toBeNull()
  })

  it('also shows a run that waits to go on after a restart, with Stop', async () => {
    const m = mockImportApi({ state: stateOf({ status: 'waiting', waitingFor: 'importer.engineAway' }) })
    mount()
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }))
    expect(m.api.importCancel).toHaveBeenCalled()
  })

  it('at the end it opens the result, offers the other source, and can be hidden', async () => {
    localStorage.setItem('nisso.import.brought', JSON.stringify([OLD.path]))
    resetImportStore()
    const m = mockImportApi({ state: stateOf(), sources: [OLD, CLAW] })
    mount()
    await screen.findByRole('button', { name: 'Stop' })
    act(() => m.push({ ...IDLE, status: 'done', result: resultOf({ done: { skills: 2 } }) }))
    await userEvent.click(await screen.findByRole('button', { name: 'What came over?' }))
    const dialog = await screen.findByRole('dialog', { name: 'What came over?' })
    expect(within(dialog).getAllByText(/2 skill/).length).toBeGreaterThan(0)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Bring over from OpenClaw too' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.queryByText('The import is done.')).toBeNull()
  })

  it('the notification opens the result', async () => {
    const m = mockImportApi({ state: { ...IDLE, status: 'done', result: resultOf({ done: { mcp: 1 } }) } })
    mount()
    await waitFor(() => expect(m.api.onOpenImport).toHaveBeenCalled())
    act(() => m.openFromMain())
    expect(await screen.findByRole('dialog', { name: 'What came over?' })).toHaveTextContent('1 MCP server')
  })
})
