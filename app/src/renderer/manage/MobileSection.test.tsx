import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { MobileStatus } from '../../shared/mobile'
import type { NissoApi } from '../../shared/ipc'
import { MobileSection } from './MobileSection'

const TS = { installed: true, running: true, loginName: 'me@x.io', dnsName: 'mac.ts.net' }
const OFF: MobileStatus = { enabled: false, url: null, tailscale: TS, error: null }
const ON: MobileStatus = { enabled: true, url: 'https://mac.ts.net:8443/', tailscale: TS, error: null }
const DEVICE = { id: 'd1', name: 'iPhone', createdAt: 1, lastSeenAt: 2, pushEnabled: false }

function mount(over: Record<string, unknown> = {}) {
  const api = {
    mobileStatus: vi.fn(async () => OFF),
    mobileSetEnabled: vi.fn(async (on: boolean) => (on ? ON : OFF)),
    mobilePairStart: vi.fn(async () => ({ code: 'ABCDEFGH', expiresAt: 1, url: 'https://mac.ts.net:8443/#pair', qrDataUrl: 'data:image/png;base64,xx' })),
    mobileDevices: vi.fn(async () => [DEVICE]),
    mobileRevoke: vi.fn(async () => {}),
    onMobileDevicesChanged: vi.fn(() => () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<MobileSection />)
  return api
}

test('the Phone access switch calls mobileSetEnabled(true)', async () => {
  const api = mount()
  const sw = await screen.findByRole('switch', { name: 'Phone access' })
  await waitFor(() => expect(sw).not.toBeDisabled())
  fireEvent.click(sw)
  await waitFor(() => expect(api.mobileSetEnabled).toHaveBeenCalledWith(true))
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
})

test('when enabled, pairing shows the QR image and the code as ABCD-EFGH', async () => {
  mount({ mobileStatus: vi.fn(async () => ON) })
  fireEvent.click(await screen.findByRole('button', { name: 'Pair a phone' }))
  const img = await screen.findByRole('img')
  expect(img).toHaveAttribute('src', 'data:image/png;base64,xx')
  expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
  expect(screen.getByText(/add it to the home screen/)).toBeInTheDocument()
})

test('each device has a Undo button calling mobileRevoke(id)', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
  await waitFor(() => expect(api.mobileRevoke).toHaveBeenCalledWith('d1'))
})

test('the Tailscale error text is shown', async () => {
  mount({ mobileStatus: vi.fn(async () => ({ ...OFF, error: 'Tailscale is not running. Start it, then try again.' })) })
  expect(await screen.findByText('Tailscale is not running. Start it, then try again.')).toBeInTheDocument()
})

test('rejected status shows "Unavailable."', async () => {
  mount({ mobileStatus: vi.fn(async () => Promise.reject(new Error('boom'))) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  expect(screen.getByRole('switch', { name: 'Phone access' })).toBeDisabled()
})

test('a device that pairs while the code is shown replaces the code with the device list', async () => {
  vi.useFakeTimers()
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  try {
    const devices = vi.fn(async () => [] as (typeof DEVICE)[])
    mount({
      mobileStatus: vi.fn(async () => ON),
      mobileDevices: devices,
      mobilePairStart: vi.fn(async () => ({ code: 'ABCDEFGH', expiresAt: Date.now() + 120_000, url: 'u', qrDataUrl: 'data:image/png;base64,xx' }))
    })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    await tick(0)
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
    await tick(2000)
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
    devices.mockResolvedValue([DEVICE])
    await tick(2000)
    expect(screen.queryByText('ABCD-EFGH')).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByText('iPhone')).toBeInTheDocument()
    const n = devices.mock.calls.length
    await tick(6000)
    expect(devices.mock.calls.length).toBe(n)
  } finally {
    vi.useRealTimers()
  }
})

test('a device with pushEnabled shows "notifications on"', async () => {
  mount({ mobileDevices: vi.fn(async () => [{ ...DEVICE, pushEnabled: true }]) })
  expect(await screen.findByText(/notifications on/)).toBeInTheDocument()
})

test('the device list reloads when the main process reports a change, and unsubscribes on unmount', async () => {
  let fire: () => void = () => {}
  const off = vi.fn()
  const devices = vi.fn(async () => [DEVICE])
  const api = mount({ mobileDevices: devices, onMobileDevicesChanged: vi.fn((cb: () => void) => { fire = cb; return off }) })
  await screen.findByText('iPhone')
  devices.mockResolvedValue([{ ...DEVICE, pushEnabled: true }])
  act(() => fire())
  expect(await screen.findByText(/notifications on/)).toBeInTheDocument()
  expect(api.onMobileDevicesChanged).toHaveBeenCalledTimes(1)
  cleanup()
  expect(off).toHaveBeenCalled()
})
