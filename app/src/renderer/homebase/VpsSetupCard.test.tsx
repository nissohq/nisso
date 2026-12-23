import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { VpsSetupRequest, VpsSetupState } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import { ARM_MS, VpsSetupCard } from './VpsSetupCard'

const req = (over: Partial<VpsSetupRequest> = {}): VpsSetupRequest => ({
  id: 'r1', by: 'mira', stage: 'confirm', host: '203.0.113.7', user: 'root', domain: '', name: 'Hetzner', keyFile: '/k/nisso_vps_ed25519',
  fingerprint: 'SHA256:abc', hostKey: 'new', bots: ['mira', 'nim'], probe: null, error: null, expiresAt: 0, ...over
})
const shown = { id: 'r1', host: '203.0.113.7', user: 'root', domain: '', name: 'Hetzner', keyFile: '/k/nisso_vps_ed25519', fingerprint: 'SHA256:abc', bots: ['mira', 'nim'] }
const probe = { note: 'free443' as const, port: 443, uses80: true, nat: false, passwordAuth: false, host: '203.0.113.7' }

async function mount(r: VpsSetupRequest | null, installing: string | null = null) {
  let push!: (s: VpsSetupState) => void
  const api = {
    homebaseVpsSetup: vi.fn(async () => ({ request: r, installing })),
    onHomebaseVpsSetup: vi.fn((cb: typeof push) => ((push = cb), () => undefined)),
    homebaseVpsSetupConfirm: vi.fn(async () => undefined),
    homebaseVpsSetupStart: vi.fn(async () => undefined),
    homebaseVpsSetupCancel: vi.fn(async () => undefined)
  }
  window.nisso = api as unknown as NissoApi
  vi.useFakeTimers({ shouldAdvanceTime: true })
  render(<VpsSetupCard />)
  await act(async () => undefined)
  const arm = () => act(async () => void vi.advanceTimersByTime(ARM_MS))
  return { api, arm, push: (s: VpsSetupState) => act(async () => push(s)) }
}
afterEach(() => vi.useRealTimers())
const button = (name: string) => screen.getByRole('button', { name })

test('nothing proposed: no card', async () => {
  await mount(null)
  expect(screen.queryByRole('region')).toBeNull()
})

test('confirm: the exact host, user and fingerprint; the press is dead at first, then sends what was shown', async () => {
  const { api, arm } = await mount(req())
  for (const v of ['203.0.113.7', 'root', 'SHA256:abc', '/k/nisso_vps_ed25519']) expect(screen.getAllByText(v).length, v).toBeGreaterThan(0)
  const b = button('It matches, continue')
  expect(b).not.toHaveFocus()
  expect(b).toBeDisabled()
  fireEvent.click(b)
  await arm()
  fireEvent.click(b)
  await waitFor(() => expect(api.homebaseVpsSetupConfirm).toHaveBeenCalledTimes(1))
  expect(api.homebaseVpsSetupConfirm).toHaveBeenCalledWith(shown)
  expect(api.homebaseVpsSetupStart).not.toHaveBeenCalled()
})

test('ready: says what is copied and where; the install sends what was shown', async () => {
  const { api, arm } = await mount(req({ stage: 'ready', probe }))
  expect(screen.getByText('This is copied to this server: 203.0.113.7')).toBeInTheDocument()
  expect(screen.getByText(/saved keys and passwords: .*mira.*nim/i)).toBeInTheDocument()
  await arm()
  fireEvent.click(button('Install on this server'))
  await waitFor(() => expect(api.homebaseVpsSetupStart).toHaveBeenCalledWith(shown))
})

test('when the proposal changes under the pointer, the button is dead again', async () => {
  const { arm, push } = await mount(req({ stage: 'ready', probe }))
  await arm()
  expect(button('Install on this server')).toBeEnabled()
  await push({ request: req({ id: 'r2', stage: 'ready', host: '198.51.100.1', probe }), installing: null })
  expect(button('Install on this server')).toBeDisabled()
})

test('a changed host key can only be cancelled', async () => {
  const { api, arm } = await mount(req({ hostKey: 'changed' }))
  await arm()
  expect(screen.queryByRole('button', { name: /match/i })).toBeNull()
  fireEvent.click(button('Cancel'))
  expect(api.homebaseVpsSetupCancel).toHaveBeenCalledWith('r1')
})

test('installing: the current step, no buttons to press', async () => {
  await mount(req({ stage: 'installing' }), 'homebase.install.user')
  expect(screen.getByText(/^Now: /)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
})

test('a failure shows the app\'s own message', async () => {
  await mount(req({ stage: 'failed', error: { code: 'homebase.setup.auth', params: {} } }))
  expect(screen.getByRole('alert')).toHaveTextContent('The server did not accept the SSH key.')
})

test('ready, from scratch: nothing is said to be copied, and the install is told so', async () => {
  const { api, arm } = await mount(req({ stage: 'ready', probe }))
  await arm()
  fireEvent.click(button('Start from scratch'))
  expect(screen.queryByText(/This is copied to this server/)).toBeNull()
  // The text under the button changed: the press is dead again for a moment.
  expect(button('Install on this server')).toBeDisabled()
  await arm()
  fireEvent.click(button('Install on this server'))
  await waitFor(() => expect(api.homebaseVpsSetupStart).toHaveBeenCalledWith(shown, undefined, true))
})
