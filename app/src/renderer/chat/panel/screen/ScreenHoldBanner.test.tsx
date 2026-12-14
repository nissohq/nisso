import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ScreenHoldInfo } from '../../../../shared/screen'
import { ScreenHoldBanner } from './ScreenHoldBanner'
import { resetHoldState } from './useScreen'

let push: ((s: Record<string, ScreenHoldInfo>) => void) | null = null
function setup(initial: Record<string, ScreenHoldInfo>) {
  const api = {
    screenHoldState: vi.fn(async () => initial),
    onScreenHoldChanged: vi.fn((cb) => {
      push = cb
      return () => (push = null)
    }),
    screenHold: vi.fn(async () => undefined)
  }
  ;(window as any).nisso = api
  return api
}

beforeEach(() => resetHoldState())
afterEach(cleanup)

test('a held bot’s conversation says so, with the refusals and the countdown; Hand back lets go', async () => {
  const api = setup({ sage: { endsAt: Date.now() + 272_000, refused: 2 } })
  render(<ScreenHoldBanner profile="sage" bot="Nisso" />)
  expect(await screen.findByText("You're driving the Mac")).toBeTruthy()
  expect(screen.getByRole('status').textContent).toMatch(/Nisso's steps on the Mac are paused · .*4:3\d/)
  fireEvent.click(screen.getByRole('button', { name: 'Hand back' }))
  await waitFor(() => expect(api.screenHold).toHaveBeenCalledWith('sage', false))
  await waitFor(() => expect(screen.queryByText("You're driving the Mac")).toBeNull())
})

test('main ends the hold by itself (timeout): the banner goes', async () => {
  setup({ sage: { endsAt: Date.now() + 10_000, refused: 0 } })
  render(<ScreenHoldBanner profile="sage" bot="Nisso" />)
  expect(await screen.findByText("You're driving the Mac")).toBeTruthy()
  act(() => push?.({}))
  expect(screen.queryByText("You're driving the Mac")).toBeNull()
})

test('another bot’s hold shows nothing here', async () => {
  const api = setup({ vesper: { endsAt: Date.now() + 10_000, refused: 0 } })
  render(<ScreenHoldBanner profile="sage" bot="Nisso" />)
  await waitFor(() => expect(api.screenHoldState).toHaveBeenCalled())
  await act(async () => {})
  expect(screen.queryByRole('status')).toBeNull()
})
