import { afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { PairScreen, ViewPairScreen } from './PairScreen'

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
const as = (ua: string, touch = 0) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  Object.defineProperty(navigator, 'maxTouchPoints', { value: touch, configurable: true })
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete (navigator as unknown as Record<string, unknown>).maxTouchPoints
})

it('on a computer: where the code comes from, and the address of this page as text and QR, without a code', async () => {
  as(MAC)
  render(<PairScreen onPair={vi.fn()} />)
  expect(screen.getByText(/Settings › Home › Pair a phone/)).toBeInTheDocument()
  expect(screen.getByText(location.origin)).toBeInTheDocument()
  expect(await screen.findByAltText('QR code with the address of this page')).toBeInTheDocument()
})

it('on a phone (an iPad too): no QR of itself; a code from the link is filled in and shown for the Home Screen', async () => {
  as(MAC, 5)
  const pad = render(<PairScreen onPair={vi.fn()} />)
  expect(screen.queryByText('This page on your phone')).toBeNull()
  pad.unmount()
  as(IPHONE, 5)
  const onPair = vi.fn(async () => {})
  render(<PairScreen onPair={onPair} initialCode="ABCD2345" />)
  expect(screen.getByLabelText('Pairing code')).toHaveValue('ABCD-2345')
  expect(screen.getByText(/Home Screen: ABCD-2345/)).toBeInTheDocument()
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
  expect(onPair).toHaveBeenCalledWith('ABCD2345', 'iPhone')
})

it('takes a code pasted with spaces, and puts the dash in', () => {
  render(<PairScreen onPair={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: ' abcd 2345 ' } })
  expect(screen.getByLabelText('Pairing code')).toHaveValue('ABCD-2345')
})

it("the Mac's view: connecting first, then what to do, and a retry", () => {
  vi.useFakeTimers()
  const onRetry = vi.fn()
  render(<ViewPairScreen onRetry={onRetry} />)
  expect(screen.getByText('Connecting…')).toBeInTheDocument()
  act(() => void vi.advanceTimersByTime(6100))
  expect(screen.getByText(/Open Connection and settings on the left/)).toBeInTheDocument()
  expect(screen.queryByLabelText('Pairing code')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(onRetry).toHaveBeenCalledOnce()
  expect(screen.getByText('Connecting…')).toBeInTheDocument()
})
