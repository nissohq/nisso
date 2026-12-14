import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import type { VaultKey } from '../../shared/vault'
import { VAULT_LOAD_TIMEOUT_MS, VaultTab } from './VaultTab'

const key = (over: Partial<VaultKey> = {}): VaultKey => ({
  id: 'fb.com|anna@x.hu|Facebook', label: 'Facebook', origin: 'fb.com', identifier: 'anna@x.hu', kind: 'login',
  source: 'engine vault', profiles: ['default'], handles: { default: ['h1'] }, ...over
})
const KEYS = [key(), key({ id: 'ads.com|anna|Ads', label: 'Ads', origin: 'ads.com', identifier: 'anna' })]
const ext = key({ id: '1Password:abc', label: 'Bank', origin: 'bank.hu', identifier: 'g', source: '1Password', profiles: [], handles: {} })
const item: InboxItem = {
  key: 'kanban:main:t9', kind: 'blocked', title: 'Ad', who: 'nim', board: 'main', taskId: 't9', at: 1,
  signal: { type: 'vault-key', origin: 'tiktok.com', reason: 'For posting' }
}

function mount(over: Record<string, unknown> = {}, items: InboxItem[] = []) {
  const api = {
    vaultOverview: vi.fn(async () => ({ keys: [...KEYS, ext], sources: [{ name: '1Password', status: 'ok' }, { name: 'Bitwarden', status: 'not installed' }] })),
    vaultAdd: vi.fn(async () => {}),
    vaultSetAccess: vi.fn(async () => {}),
    vaultChangePassword: vi.fn(async () => {}),
    vaultRemove: vi.fn(async () => {}),
    inboxUnblock: vi.fn(async () => {}),
    bots: vi.fn(async () => [{ name: 'nim', displayName: 'Nim', state: 'idle' }]),
    inbox: vi.fn(async () => items),
    onInbox: vi.fn(() => () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<VaultTab />)
  return api
}

test('lists engine vault keys (host as title, "identifier · kind", N bot) with search, and 1Password/Bitwarden as read-only', async () => {
  mount()
  const fb = await screen.findByRole('button', { name: /fb\.com/ })
  expect(fb).toHaveTextContent('anna@x.hu · login')
  expect(fb).toHaveTextContent('1 bot')
  expect(screen.getByText('ads.com')).toBeInTheDocument()
  expect(screen.getByText('bank.hu')).toBeInTheDocument()
  expect(screen.getByText('editable')).toBeInTheDocument()
  expect(screen.getByText('read-only')).toBeInTheDocument()
  expect(screen.getByText('Bitwarden')).toBeInTheDocument()
  expect(screen.getByText('Not connected')).toBeInTheDocument()
  fireEvent.click(screen.getByText('bank.hu'))
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ads' } })
  await waitFor(() => expect(screen.queryByRole('button', { name: /fb\.com/ })).toBeNull())
  expect(screen.getAllByText('ads.com').length).toBeGreaterThan(0)
})

test('selecting a key shows Page, User, the masked Password and one switch per bot; the main bot is on and disabled', async () => {
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
  const data = screen.getByRole('region', { name: 'Details' })
  expect(within(data).getByText('Facebook')).toBeInTheDocument()
  expect(within(data).getByText('fb.com')).toBeInTheDocument()
  expect(within(data).getByText('anna@x.hu')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'fb.com' })).toBeInTheDocument()
  expect(screen.getByText('••••••••••')).toBeInTheDocument()
  const main = await screen.findByRole('switch', { name: 'Nisso' })
  expect(main).toHaveAttribute('aria-checked', 'true')
  expect(main).toBeDisabled()
  expect(screen.getByRole('switch', { name: 'Nim' })).toHaveAttribute('aria-checked', 'false')
})

test('turning a bot on opens the password dialog; submit calls vaultSetAccess(id,nim,true,pw,null); the secret is cleared', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
  fireEvent.click(await screen.findByRole('switch', { name: 'Nim' }))
  const pw = screen.getByLabelText('Password') as HTMLInputElement
  expect(pw).toHaveAttribute('type', 'password')
  expect(pw).toHaveAttribute('autocomplete', 'off')
  fireEvent.change(pw, { target: { value: 'secret' } })
  // one of 2FA key / "No 2FA" is required
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.vaultSetAccess).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText('No 2FA'))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(pw.value).toBe('')
  await waitFor(() => expect(api.vaultSetAccess).toHaveBeenCalledWith(KEYS[0].id, 'nim', true, 'secret', null))
  await waitFor(() => expect(screen.queryByLabelText('Password')).toBeNull())
})

test('2FA key is passed as the otp string', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Change password' }))
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fresh' } })
  const otp = screen.getByLabelText('2FA key')
  expect(otp).toHaveAccessibleDescription('or tick: No 2FA')
  fireEvent.change(otp, { target: { value: 'JBSW' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.vaultChangePassword).toHaveBeenCalledWith(KEYS[0].id, 'fresh', 'JBSW'))
})

test('Delete confirms inline, then vaultRemove', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  expect(api.vaultRemove).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.vaultRemove).toHaveBeenCalledWith(KEYS[0].id))
})

test('"Asked for by bots, but missing" lists vault-key inbox items; Add prefills origin; after save it calls vaultAdd then inboxUnblock', async () => {
  const api = mount({}, [item, { ...item, key: 'k2', signal: { type: '2fa', origin: 'x.hu' } }])
  expect(await screen.findByText('Requested by bots, not yet added')).toBeInTheDocument()
  expect(await screen.findByText(/tiktok\.com/)).toBeInTheDocument()
  expect(screen.queryByText('x.hu')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  expect((screen.getByLabelText('Site') as HTMLInputElement).value).toBe('tiktok.com')
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'anna' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } })
  fireEvent.click(screen.getByLabelText('No 2FA'))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.inboxUnblock).toHaveBeenCalledWith('kanban:main:t9', 'Key added: tiktok.com'))
  expect(api.vaultAdd).toHaveBeenCalledWith(expect.objectContaining({ origin: 'tiktok.com', identifier: 'anna', password: 'pw' }), ['default', 'nim'])
})

test('an inbox item with an old-shape signal still lists under "Asked for by bots"', async () => {
  mount({}, [{ ...item, signal: { tipus: 'vault-key', origin: 'tiktok.com', miert: 'For posting' } as never }])
  expect(await screen.findByText('Requested by bots, not yet added')).toBeInTheDocument()
  expect(await screen.findByText(/For posting/)).toBeInTheDocument()
})

test('Add for a request from an unknown profile adds the key to default only', async () => {
  const api = mount({}, [{ ...item, who: 'ghost' }])
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'anna' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } })
  fireEvent.click(screen.getByLabelText('No 2FA'))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.inboxUnblock).toHaveBeenCalledWith('kanban:main:t9', 'Key added: tiktok.com'))
  expect(api.vaultAdd).toHaveBeenCalledWith(expect.objectContaining({ origin: 'tiktok.com' }), ['default'])
})

test('a failed save shows the error and keeps the dialog without the password text', async () => {
  const api = mount({ vaultChangePassword: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'x': Error: did not work")) })
  fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Change password' }))
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'hemlig' } })
  fireEvent.click(screen.getByLabelText('No 2FA'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  expect(await screen.findByRole('alert')).toHaveTextContent('did not work')
  expect(screen.getByRole('alert').textContent).not.toContain('hemlig')
  expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('')
  expect(api.vaultChangePassword).toHaveBeenCalledTimes(1)
})

test('while the overview is loading the list says so instead of showing empty sections', async () => {
  let done: (v: { keys: VaultKey[]; sources: [] }) => void = () => {}
  mount({ vaultOverview: vi.fn(() => new Promise((r) => (done = r))) })
  expect(await screen.findByText('Loading…')).toBeInTheDocument()
  await act(async () => done({ keys: KEYS, sources: [] }))
  expect(await screen.findByText('fb.com')).toBeInTheDocument()
  expect(screen.queryByText('Loading…')).toBeNull()
})

describe('on mobile', () => {
  beforeEach(() => {
    ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  })
  afterEach(() => {
    delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  })

  test('on mobile, no control calls vaultAdd, vaultSetAccess, vaultChangePassword or vaultRemove, and the note shows', async () => {
    const api = mount({}, [item])
    fireEvent.click(await screen.findByRole('button', { name: /fb\.com/ }))
    expect(screen.getByText('Keys can only be changed on the Mac.')).toBeInTheDocument()
    expect(screen.getByText('no access')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).toBeNull()
    for (const name of ['New key', 'Change password', 'Delete', 'Add']) expect(screen.queryByRole('button', { name })).toBeNull()
    for (const b of screen.getAllByRole('button')) fireEvent.click(b)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.vaultAdd).not.toHaveBeenCalled()
    expect(api.vaultSetAccess).not.toHaveBeenCalled()
    expect(api.vaultChangePassword).not.toHaveBeenCalled()
    expect(api.vaultRemove).not.toHaveBeenCalled()
  })
})

describe('when the overview does not arrive', () => {
  afterEach(() => vi.useRealTimers())

  test('a null overview shows "Unavailable." and Retry loads again', async () => {
    const api = mount({ vaultOverview: vi.fn(async () => null) })
    expect(await screen.findByText(/Unavailable\./)).toBeInTheDocument()
    expect(screen.queryByText('Loading…')).toBeNull()
    api.vaultOverview.mockResolvedValue({ keys: KEYS, sources: [] } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: /fb\.com/ })).toBeInTheDocument()
    expect(api.vaultOverview).toHaveBeenCalledTimes(2)
  })

  test('an overview that never answers turns from "Loading…" into "Unavailable." after the timeout', async () => {
    vi.useFakeTimers()
    mount({ vaultOverview: vi.fn(() => new Promise(() => {})) })
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VAULT_LOAD_TIMEOUT_MS)
    })
    expect(screen.getByText(/Unavailable\./)).toBeInTheDocument()
    expect(screen.queryByText('Loading…')).toBeNull()
  })
})

