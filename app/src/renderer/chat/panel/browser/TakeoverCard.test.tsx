import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserState, TakeoverRequest } from '../../../../shared/browser'
import { onOpenInfoTab } from '../infoTab'
import { TakeoverCard } from './TakeoverCard'

const now = Date.now()
const tk: TakeoverRequest = {
  id: 'tk_1', profile: 'sage', sessionId: 's1', kind: 'sign_in', instruction: 'Sign in to the Meta Business account.',
  site: 'business.facebook.com', createdAt: now, expiresAt: now + 30 * 60_000, status: 'pending'
}
const base: BrowserState = { profile: 'sage', enabled: true, tabs: [], control: 'bot', takeover: tk }

let push: ((s: BrowserState) => void) | null = null
function mount(state: BrowserState, sessionId = 's1') {
  const api = {
    browserState: vi.fn(async () => state),
    onBrowserChanged: vi.fn((cb) => {
      push = cb
      return () => (push = null)
    }),
    browserHold: vi.fn(async () => undefined),
    browserTakeoverAnswer: vi.fn(async () => undefined)
  }
  ;(window as any).nisso = api
  render(<TakeoverCard profile="sage" sessionId={sessionId} infoKey={`nisso:${sessionId}`} bot="Nisso" />)
  return api
}

afterEach(cleanup)

describe('in-chat "Take over" card', () => {
  it('shows the pending request of this conversation as in the mock', async () => {
    mount(base)
    expect(await screen.findByText('Take over: sign-in needed')).toBeTruthy()
    expect(screen.getByText('business.facebook.com · waits 30 minutes')).toBeTruthy()
    expect(screen.getByText(/You type the password into the page; Nisso does not see it\./)).toBeTruthy()
  })

  it('Take over holds the browser and opens the Browser tab of this conversation', async () => {
    const api = mount(base)
    const opened = vi.fn()
    const off = onOpenInfoTab(opened)
    fireEvent.click(await screen.findByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(api.browserHold).toHaveBeenCalledWith('sage', true))
    await waitFor(() => expect(opened).toHaveBeenCalledWith({ sessionKey: 'nisso:s1', tab: 'browser' }))
    off()
    // the hold is explicit now: the card gives way to the tab
    act(() => push?.({ ...base, control: 'user-explicit' }))
    expect(screen.queryByText('Take over: sign-in needed')).toBeNull()
  })

  it('Skip answers skipped', async () => {
    const api = mount(base)
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(api.browserTakeoverAnswer).toHaveBeenCalledWith('tk_1', 'skipped'))
  })

  it('another conversation’s request, or none, shows nothing', async () => {
    const api = mount(base, 's2')
    await waitFor(() => expect(api.browserState).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByText(/Take over/)).toBeNull()
    act(() => push?.({ ...base, takeover: undefined }))
    expect(screen.queryByText(/Take over/)).toBeNull()
  })
})

it('where there is no Browser tab, it opens the conversation where there is one, and holds nothing yet', async () => {
  const api = { browserState: vi.fn(async () => base), browserHold: vi.fn() }
  ;(window as any).nisso = api
  const onElsewhere = vi.fn()
  render(<TakeoverCard profile="sage" sessionId="s1" infoKey="nisso:s1" bot="Nisso" onElsewhere={onElsewhere} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Open in Nisso' }))
  expect(onElsewhere).toHaveBeenCalledTimes(1)
  expect(api.browserHold).not.toHaveBeenCalled()
})
