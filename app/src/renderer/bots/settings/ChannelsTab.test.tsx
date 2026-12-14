import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { MessagingPlatform, PlatformEnvVar, PlatformUpdate } from '../../../shared/admin'
import type { NissoApi } from '../../../shared/ipc'
import { ManagedProfileContext } from '../../manage/ManagedProfile'
import { ChannelsTab } from './ChannelsTab'

const envVar = (key: string, isSet: boolean): PlatformEnvVar => ({
  key, prompt: key, description: '', help: '', url: null, required: true, isSet, isPassword: true, isList: false, value: null, redacted: isSet ? 'tok…1234' : '', advanced: false
})
const telegram: MessagingPlatform = {
  id: 'telegram', name: 'Telegram', description: '', docsUrl: null, enabled: true, configured: true, gatewayRunning: true,
  state: 'connected', errorMessage: null, envVars: [envVar('TELEGRAM_BOT_TOKEN', true), envVar('TELEGRAM_ALLOWED_USERS', false)]
}

function mount() {
  const api = {
    adminMessagingPlatforms: vi.fn(async () => [telegram]),
    adminUpdatePlatform: vi.fn(async (_id: string, _u: PlatformUpdate, _p: string) => {}),
    adminTestPlatform: vi.fn(async () => ({ ok: true, message: 'ok' })),
    openExternal: vi.fn(async () => {})
  }
  window.nisso = api as unknown as NissoApi
  render(<ManagedProfileContext.Provider value={{ profile: 'nim', setProfile: () => {} }}><ChannelsTab /></ManagedProfileContext.Provider>)
  return api
}

async function openTelegram() {
  fireEvent.click(await screen.findByRole('button', { name: /Telegram/, expanded: false }))
}

afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})

test('on mobile, the credentials are read-only and no control writes env or clearEnv', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  const api = mount()
  await openTelegram()
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input.bs-input'))
  expect(inputs).toHaveLength(2)
  for (const i of inputs) {
    expect(i).toHaveAttribute('readonly')
    fireEvent.change(i, { target: { value: 'leaked' } })
  }
  expect(screen.getByText('Mac only')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  // Click every control except the row toggle (which would collapse the detail).
  for (const b of screen.queryAllByRole('button').filter((x) => !x.hasAttribute('aria-expanded'))) fireEvent.click(b)
  await waitFor(() => expect(api.adminTestPlatform).toHaveBeenCalled())
  for (const [, update] of api.adminUpdatePlatform.mock.calls) {
    expect(update.env).toBeUndefined()
    expect(update.clearEnv).toBeUndefined()
  }
  // The non-secret enable switch stays usable on the phone.
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled())
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => expect(api.adminUpdatePlatform).toHaveBeenCalledWith('telegram', { enabled: false }, 'nim'))
  expect(api.adminUpdatePlatform).toHaveBeenCalledTimes(1)
  expect(api.adminUpdatePlatform).toHaveBeenCalledWith('telegram', { enabled: false }, 'nim')
})

test('on desktop, Save saves env and Delete clears a key', async () => {
  const api = mount()
  await openTelegram()
  expect(screen.queryByText('Mac only')).toBeNull()
  const input = document.querySelector('input.bs-input') as HTMLInputElement
  expect(input).not.toHaveAttribute('readonly')
  fireEvent.change(input, { target: { value: 'new-token' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.adminUpdatePlatform).toHaveBeenCalledWith('telegram', { env: { TELEGRAM_BOT_TOKEN: 'new-token' } }, 'nim'))
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(api.adminUpdatePlatform).toHaveBeenCalledWith('telegram', { clearEnv: ['TELEGRAM_BOT_TOKEN'] }, 'nim'))
})
