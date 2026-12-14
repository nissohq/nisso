import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { encodeError, LocalizedError } from '../../../shared/i18n/errors'
import type { NissoApi } from '../../../shared/ipc'
import type { JoinRequest } from '../../../shared/sharing-host'
import { clearBotToast, currentBotToast } from '../../bots/actions/toast'
import { guest, overview, request, share } from './fixtures'
import { JoinDialog } from './JoinDialog'
import { resetJoining } from './joining'
import { SharingSection } from './SharingSection'
import { ARM_MS } from '../../ui/useArmed'

beforeEach(() => {
  resetJoining()
  act(() => clearBotToast())
})

const REQUEST = request()

function mount(over: Record<string, unknown> = {}) {
  const api = {
    sharingAnswer: vi.fn(async () => 'g1'),
    sharingGet: vi.fn(async () => overview({ guests: [guest({ id: 'g9', name: 'Anna', login: 'anna@example.com' })] })),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const onClose = vi.fn()
  function Host({ gone }: { gone?: boolean }) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>open</button>
        {open && <JoinDialog request={REQUEST} gone={!!gone} onClose={() => (onClose(), setOpen(false))} />}
      </>
    )
  }
  const view = render(<Host />)
  return { api, onClose, view, gone: () => view.rerender(<Host gone />) }
}
const open = () => userEvent.click(screen.getByRole('button', { name: 'open' }))
const approve = () => screen.getByRole('button', { name: 'It matches, let them in' })
const armed = () => waitFor(() => expect(approve()).toBeEnabled(), { timeout: ARM_MS + 1500 })

test('shows the number large, who it is, and asks to call them', async () => {
  mount()
  await open()
  const d = await screen.findByRole('dialog', { name: 'Anna wants to join' })
  expect(within(d).getByRole('img', { name: '0 4 8 2 9 1' })).toHaveTextContent('048 291')
  expect(d).toHaveTextContent('Anna MacBook Air')
  expect(d).toHaveTextContent('anna@example.com')
  expect(d).toHaveTextContent('Nim, Tess')
  expect(d).toHaveTextContent(/Call them/)
})

test('a stray click or key press while it appears answers nothing', async () => {
  const { api } = mount()
  await open()
  await screen.findByRole('dialog')
  expect(approve()).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Refuse' })).toBeDisabled()
  await userEvent.click(approve())
  await userEvent.keyboard('{Enter} {Enter}')
  expect(api.sharingAnswer).not.toHaveBeenCalled()
  await armed()
  await userEvent.keyboard('{Enter} ') // the focus is on none of the buttons
  expect(api.sharingAnswer).not.toHaveBeenCalled()
})

test('approving, with everything ready', async () => {
  const { api, onClose } = mount()
  await open()
  await armed()
  await userEvent.dblClick(approve())
  expect(api.sharingAnswer).toHaveBeenCalledTimes(1)
  expect(api.sharingAnswer).toHaveBeenCalledWith('r1', true)
  expect(await screen.findByRole('dialog', { name: 'Anna can come in' })).toBeInTheDocument()
  expect(screen.queryByText(/does not work yet/)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(onClose).toHaveBeenCalled()
})

test('after approving, what is not ready says why', async () => {
  mount({
    sharingGet: vi.fn(async () =>
      overview({ guests: [guest({ name: 'Anna', login: 'anna@example.com', shares: [share(), share({ id: 's2', botName: 'Tess', state: 'stopped', reason: encodeError('sharing.memoryNotReady') })] })] })
    )
  })
  await open()
  await armed()
  await userEvent.click(approve())
  const list = within(await screen.findByRole('list', { name: 'But this does not work yet:' }))
  expect(list.getByText(/Tess: The bot's memory isn't ready yet/)).toBeInTheDocument()
  expect(list.getAllByRole('listitem')).toHaveLength(1)
})

test('until when, and of two with the same name the right one', async () => {
  mount({
    sharingAnswer: vi.fn(async () => 'g2'),
    sharingGet: vi.fn(async () =>
      overview({ guests: [
        guest({ id: 'g2', name: 'Anna', login: 'anna@example.com', createdAt: 1, shares: [share()] }),
        guest({ id: 'g1', name: 'Anna', login: 'anna@example.com', createdAt: 2, shares: [share({ id: 's2', botName: 'Tess', state: 'stopped', reason: encodeError('sharing.memoryNotReady') })] })
      ] })
    )
  })
  await open()
  expect(screen.getByText('Until')).toBeInTheDocument()
  await armed()
  await userEvent.click(approve())
  expect(await screen.findByRole('dialog', { name: 'Anna can come in' })).toBeInTheDocument()
  expect(screen.queryByText(/Tess/)).toBeNull()
})

test('refusing closes it', async () => {
  const { api, onClose } = mount()
  await open()
  await armed()
  await userEvent.click(screen.getByRole('button', { name: 'Refuse' }))
  expect(api.sharingAnswer).toHaveBeenCalledWith('r1', false)
  await waitFor(() => expect(onClose).toHaveBeenCalled())
})

test('an answer that fails is said, and can be given again', async () => {
  mount({ sharingAnswer: vi.fn(async () => Promise.reject(new LocalizedError('sharing.storeBroken'))) })
  await open()
  await armed()
  await userEvent.click(approve())
  expect(await screen.findByRole('alert')).toHaveTextContent(/list of shares is damaged/)
  expect(approve()).toBeEnabled()
})

test('a request that is over cannot be answered; one being approved does not count as such', async () => {
  let done: () => void = () => {}
  const a = mount({ sharingAnswer: vi.fn(() => new Promise<string>((r) => (done = () => r('g1')))) })
  await open()
  await armed()
  await userEvent.click(approve())
  expect(await screen.findByText(/This can take a few minutes/)).toBeInTheDocument()
  a.gone()
  expect(screen.queryByText(/This request is over/)).toBeNull()
  await act(async () => done())
  expect(await screen.findByRole('dialog', { name: 'Anna can come in' })).toBeInTheDocument()
  a.view.unmount()
  const b = mount()
  await open()
  b.gone()
  expect(screen.getByText(/This request is over/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'It matches, let them in' })).toBeNull()
})

test('another request must be read anew', async () => {
  window.nisso = {} as NissoApi
  const ui = (r: JoinRequest) => <JoinDialog request={r} gone={false} onClose={() => {}} />
  const { rerender } = render(ui(request()))
  await armed()
  rerender(ui(request({ id: 'r2', number: '111111' })))
  expect(approve()).toBeDisabled()
})

test('while approving it can be closed, and goes on; a failure after that is said all the same', async () => {
  let fail: (e: unknown) => void = () => {}
  const { onClose, api } = mount({ sharingAnswer: vi.fn(() => new Promise((_r, j) => (fail = j))) })
  await open()
  await armed()
  await userEvent.click(approve())
  expect(await screen.findByText(/goes on in the background/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Refuse' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onClose).toHaveBeenCalled()
  // Opened again it is still under way, and cannot be answered twice.
  await open()
  expect(screen.getByText(/goes on in the background/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'It matches, let them in' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  expect(currentBotToast()).toBeNull()
  await act(async () => fail(new LocalizedError('sharing.storeBroken')))
  expect(currentBotToast()).toMatchObject({ tone: 'bad', text: expect.stringMatching(/^Letting Anna in did not work: .*list of shares is damaged/) })
  await open()
  expect(screen.getByRole('alert')).toHaveTextContent(/list of shares is damaged/)
  expect(api.sharingAnswer).toHaveBeenCalledTimes(1)
})

test('refusing cannot be closed until it is done', async () => {
  const { onClose } = mount({ sharingAnswer: vi.fn(() => new Promise(() => {})) })
  await open()
  await armed()
  await userEvent.click(screen.getByRole('button', { name: 'Refuse' }))
  await userEvent.keyboard('{Escape}')
  expect(onClose).not.toHaveBeenCalled()
})

test('what failed after closing stays on the overview until it is read', async () => {
  let fail: (e: unknown) => void = () => {}
  window.nisso = { sharingGet: vi.fn(async () => overview({ requests: [request()] })), sharingKept: vi.fn(async () => []), onSharingChanged: () => () => {}, sharingAnswer: vi.fn(() => new Promise((_r, j) => (fail = j))) } as unknown as NissoApi
  const first = render(<SharingSection />)
  await userEvent.click(await screen.findByRole('button', { name: 'Show me: Anna' }))
  await armed()
  await userEvent.click(approve())
  await userEvent.click(await screen.findByRole('button', { name: 'Close' }))
  first.unmount()
  await act(async () => fail(new LocalizedError('sharing.storeBroken')))
  render(<SharingSection />)
  expect(await screen.findByRole('alert')).toHaveTextContent(/Letting Anna in did not work: .*list of shares is damaged/)
  await userEvent.click(screen.getByRole('button', { name: 'OK' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

describe('after closing, letting them in', () => {
  const closed = async (theirs: Parameters<typeof share>[0][]) => {
    let done: () => void = () => {}
    const after = overview({ guests: [guest({ name: 'Anna', login: 'anna@example.com', shares: theirs.map((x) => share(x)) })] })
    let asked = overview({ requests: [request()] })
    window.nisso = { sharingGet: vi.fn(async () => asked), sharingKept: vi.fn(async () => []), onSharingChanged: () => () => {}, sharingAnswer: vi.fn(() => new Promise<string>((r) => (done = () => r('g1')))) } as unknown as NissoApi
    const view = render(<SharingSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Show me: Anna' }))
    await armed()
    await userEvent.click(approve())
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }))
    view.unmount()
    asked = after
    await act(async () => done())
    render(<SharingSection />)
    await screen.findByRole('button', { name: 'Manage: Anna' })
  }

  test('what does not work is told, with why, and stays on the overview', async () => {
    await closed([{}, { id: 's2', botName: 'Tess', state: 'stopped', reason: encodeError('sharing.memoryNotReady') }])
    expect(currentBotToast()?.text).toMatch(/^Anna .*Tess: The bot's memory isn't ready yet/)
    expect(currentBotToast()?.text).not.toMatch(/Nim/)
    expect(screen.getByRole('alert')).toHaveTextContent(/Tess: The bot's memory isn't ready yet/)
    await userEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('when all works nothing is said', async () => {
    await closed([{}])
    expect(currentBotToast()).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
