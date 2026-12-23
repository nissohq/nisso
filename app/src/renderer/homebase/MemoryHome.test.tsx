import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { MemoryHomeStatus } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import { MemoryHomeChoice, MemoryHomeGroup } from './MemoryHome'
import { EMPTY_VPS_FORM, vpsInput } from './VpsFields'

afterEach(cleanup)
const ST: MemoryHomeStatus = { home: 'mac', held: false, connected: true, step: null, waiting: 0, behindBytes: 0, error: null }

function mount(st: MemoryHomeStatus | null) {
  let push: (s: MemoryHomeStatus | null) => void = () => undefined
  const api = {
    homebaseMemory: vi.fn(async () => st),
    onHomebaseMemory: vi.fn((cb: typeof push) => ((push = cb), () => undefined)),
    homebaseMemoryMove: vi.fn(async () => undefined),
    homebaseMemoryRetry: vi.fn(async () => undefined)
  }
  window.nisso = api as unknown as NissoApi
  const r = render(<MemoryHomeGroup />)
  return { api, r, push: (s: MemoryHomeStatus) => act(() => push(s)) }
}

test('nothing without Hindsight on two machines', async () => {
  const { api, r } = mount(null)
  await waitFor(() => expect(api.homebaseMemory).toHaveBeenCalled())
  expect(r.container).toBeEmptyDOMElement()
})

test('the switch asks first, then moves; the steps are shown', async () => {
  const { api, push } = mount(ST)
  fireEvent.click(await screen.findByRole('button', { name: 'VPS' }))
  expect(api.homebaseMemoryMove).not.toHaveBeenCalled()
  expect(screen.getByRole('alertdialog')).toHaveTextContent(/get in sync first/)
  fireEvent.click(screen.getByRole('button', { name: 'Move it' }))
  await waitFor(() => expect(api.homebaseMemoryMove).toHaveBeenCalledWith('vps', false))
  push({ ...ST, step: 'level' })
  expect(screen.getByText('Syncing and comparing')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'VPS' })).toBeDisabled()
})

test('without the VPS it can only be taken back here, with a warning of what is lost', async () => {
  const { api } = mount({ ...ST, home: 'vps', connected: false, waiting: 2 })
  expect(await screen.findByText('2 new memories wait for the other machine.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'This Mac' }))
  expect(screen.getByRole('alertdialog')).toHaveTextContent(/is lost from the shared memory/)
  fireEvent.click(screen.getByRole('button', { name: 'Move it here without a sync' }))
  await waitFor(() => expect(api.homebaseMemoryMove).toHaveBeenCalledWith('mac', true))
  cleanup()
  mount({ ...ST, connected: false })
  expect(await screen.findByRole('button', { name: 'VPS' })).toBeDisabled()
})

test('a failure names its reason and can be tried again', async () => {
  const { api } = mount({ ...ST, home: null, error: { code: 'memhome.noRoom', params: { gb: '12' } } })
  expect(await screen.findByText(/at least 12 GB/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Copy to the VPS' }))
  await waitFor(() => expect(api.homebaseMemoryRetry).toHaveBeenCalled())
})

test('adding a VPS: the choice is there only with Hindsight, and it goes with the form', async () => {
  window.nisso = { engineInfo: vi.fn(async () => ({ memoryBackend: 'nisso' })) } as unknown as NissoApi
  const { container } = render(<MemoryHomeChoice form={EMPTY_VPS_FORM} onChange={() => undefined} />)
  await act(async () => undefined)
  expect(container).toBeEmptyDOMElement()
  cleanup()
  window.nisso = { engineInfo: vi.fn(async () => ({ memoryBackend: 'hindsight' })) } as unknown as NissoApi
  const onChange = vi.fn()
  render(<MemoryHomeChoice form={EMPTY_VPS_FORM} onChange={onChange} />)
  expect(await screen.findByRole('button', { name: 'This Mac' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'VPS' }))
  expect(vpsInput(onChange.mock.calls[0][0]).memoryHome).toBe('vps')
})

it('a VPS that is there again but empty: the memory can be taken over by the Mac', async () => {
  const { api } = mount({ ...ST, home: 'vps', error: { code: 'memhome.homeGone', params: {} } })
  fireEvent.click(await screen.findByRole('button', { name: /Mac/ }))
  const dialog = await screen.findByRole('alertdialog')
  const buttons = dialog.querySelectorAll('button')
  fireEvent.click(buttons[buttons.length - 1])
  await waitFor(() => expect(api.homebaseMemoryMove).toHaveBeenCalledWith('mac', true))
})

it('a held memory can go on without the machine that is away, and only then', async () => {
  const { api } = mount({ ...ST, held: true, connected: false })
  const go = (await screen.findAllByRole('button')).at(-1)!
  fireEvent.click(go)
  const buttons = (await screen.findByRole('alertdialog')).querySelectorAll('button')
  fireEvent.click(buttons[buttons.length - 1])
  await waitFor(() => expect(api.homebaseMemoryMove).toHaveBeenCalledWith('mac', true))
})
