import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { VpsDevice, VpsEdgeInfo } from '../../shared/homebase'
import { encodeError } from '../../shared/i18n/errors'
import { VpsAccess } from './VpsAccess'

const dev = (id: string, name: string, kind: VpsDevice['kind'], self = false): VpsDevice => ({ id, name, kind, self, createdAt: 1, lastSeenAt: 1_700_000_000_000, lastSeenIp: '198.51.100.7', pushEnabled: false })
const ME = dev('0000000000000001', 'MacBook', 'mac', true)
const PHONE = dev('0000000000000002', 'iPhone', 'phone')
const OTHER = dev('0000000000000003', 'Old Mac', 'mac')
const HTTPS: VpsEdgeInfo = { transport: 'https', host: '203.0.113.7', selfsigned: false, forward: null }

function mount(edge: VpsEdgeInfo, list: VpsDevice[]) {
  const s = { list }
  const api = {
    homebaseVpsEdge: vi.fn(async () => edge),
    homebaseVpsDevices: vi.fn(async () => s.list),
    homebaseVpsPairCode: vi.fn(async () => ({ code: 'ABCD-EFGH', expiresAt: Date.now() + 300_000, url: 'https://203.0.113.7/pair#code=ABCD-EFGH', qrDataUrl: 'data:image/png;base64,AA==' })),
    homebaseVpsRevoke: vi.fn(async (id: string) => void (s.list = s.list.filter((d) => d.id !== id))),
    homebaseVpsAuthLog: vi.fn(async () => [{ at: 1, event: 'session.fail', ip: '192.0.2.9', count: 4 }]),
    homebaseVpsRepair: vi.fn(async (): Promise<unknown> => ({ url: 'https://203.0.113.7:47843', changed: true, phonesOk: true }))
  }
  ;(window as unknown as { nisso: unknown }).nisso = api
  const onChanged = vi.fn()
  render(<VpsAccess onChanged={onChanged} />)
  return { api, s, onChanged }
}
beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }))
afterEach(() => vi.useRealTimers())

it('pairs a phone: QR and code, then the new device is named at once with Revoke', async () => {
  const m = mount(HTTPS, [ME])
  fireEvent.click(await screen.findByRole('button', { name: 'Pair' }))
  expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
  expect(screen.getByAltText('QR code for pairing the phone')).toBeInTheDocument()
  expect(screen.getByLabelText('Link for the phone')).toHaveTextContent('https://203.0.113.7/pair#code=ABCD-EFGH')
  expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
  // D49: what pairing a phone means, said where it is done.
  expect(screen.getByText(/whoever uses this phone has full control of Nisso on the VPS/)).toBeInTheDocument()
  m.s.list = [ME, PHONE]
  await act(async () => void (await vi.advanceTimersByTimeAsync(3100)))
  const told = await screen.findByText('New device paired: iPhone (from 198.51.100.7)')
  expect(screen.queryByText('ABCD-EFGH')).toBeNull()
  fireEvent.click(within(told.closest('[role=status]') as HTMLElement).getByRole('button', { name: 'Revoke' }))
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' }))
  await waitFor(() => expect(m.api.homebaseVpsRevoke).toHaveBeenCalledWith(PHONE.id))
  await waitFor(() => expect(screen.queryByText('iPhone')).toBeNull())
  // A phone never had the sync key: nothing more is asked.
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('this Mac cannot remove itself; removing another Mac offers a new sync key (D26)', async () => {
  const m = mount(HTTPS, [ME, OTHER])
  await screen.findByText('Old Mac')
  const buttons = screen.getAllByRole('button', { name: 'Revoke' })
  expect(buttons).toHaveLength(1)
  fireEvent.click(buttons[0])
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' }))
  const ask = await screen.findByRole('alertdialog', { name: 'Replace the sync key too?' })
  await waitFor(() => expect(within(ask).getByRole('button', { name: 'Replace the key' })).toBeEnabled())
  fireEvent.click(within(ask).getByRole('button', { name: 'Replace the key' }))
  await waitFor(() => expect(m.api.homebaseVpsRepair).toHaveBeenCalledWith({ action: 'rotateKey' }))
})

it('the log is in plain words', async () => {
  mount(HTTPS, [ME])
  fireEvent.click(await screen.findByRole('button', { name: 'Show' }))
  expect(await screen.findByText(/connection refused\s+192\.0\.2\.9\s+×4/)).toBeInTheDocument()
})

it('both ports taken: no phone pairing, the snippet and "check again"', async () => {
  const m = mount({ ...HTTPS, selfsigned: true, forward: { nginx: 'NGINX-SNIPPET', caddy: 'CADDY-SNIPPET' } }, [ME])
  expect(await screen.findByText('NGINX-SNIPPET')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Pair' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(m.api.homebaseVpsRepair).toHaveBeenCalledWith({ action: 'rechoose', forwarded80: true }))
  expect(await screen.findByText(/Pair your phones again/)).toBeInTheDocument()
  expect(m.onChanged).toHaveBeenCalled()
})

it('a Tailscale VPS offers only the public address; a failure keeps the form and says why', async () => {
  const m = mount({ transport: 'tailnet', host: 'anna-home.tail1.ts.net', selfsigned: false, forward: null }, [])
  fireEvent.click(await screen.findByRole('button', { name: 'Set up' }))
  expect(m.api.homebaseVpsDevices).not.toHaveBeenCalled()
  expect(screen.queryByText('Repair connection')).toBeNull()
  m.api.homebaseVpsRepair.mockRejectedValueOnce(new Error(encodeError('homebase.edge.publishUnreachable', { port: '443' })))
  fireEvent.click(screen.getByRole('button', { name: 'Start' }))
  expect(await screen.findByText(/keeps using Tailscale/)).toBeInTheDocument()
  expect(m.api.homebaseVpsRepair).toHaveBeenCalledWith({ action: 'publish' })
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})

it('a revoked Mac sees the reason and can still repair the connection', async () => {
  const m = mount(HTTPS, [])
  m.api.homebaseVpsDevices.mockRejectedValue(new Error(encodeError('homebase.edge.macRevoked')))
  await act(async () => undefined)
  fireEvent.click(await screen.findByRole('button', { name: 'Repair' }))
  await waitFor(() => expect(m.api.homebaseVpsRepair).toHaveBeenCalledWith({ action: 'connection' }))
})
