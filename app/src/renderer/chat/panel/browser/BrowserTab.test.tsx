import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserState } from '../../../../shared/browser'
import { BrowserTab } from './BrowserTab'
import { clock, splitUrl, statusBar, tileLetter, waitsFor } from './model'

const TAB = { id: 'T1', title: 'Campaigns – Google Ads', url: 'https://ads.google.com/aw/campaigns?ocid=1', loading: false, active: true }
const base: BrowserState = { profile: 'sage', enabled: true, tabs: [TAB], control: 'bot' }

let push: ((s: BrowserState) => void) | null = null
let api: Record<string, ReturnType<typeof vi.fn>>

function mount(state: BrowserState) {
  api = {
    browserState: vi.fn(async () => state),
    onBrowserChanged: vi.fn((cb) => {
      push = cb
      return () => (push = null)
    }),
    browserSetEnabled: vi.fn(async (_p, on) => ({ ...state, enabled: on })),
    browserAttach: vi.fn(async () => undefined),
    browserFreeze: vi.fn(async () => undefined),
    browserNavigate: vi.fn(async () => undefined),
    browserNav: vi.fn(async () => undefined),
    browserTab: vi.fn(async () => undefined),
    browserHold: vi.fn(async () => undefined),
    browserTypeText: vi.fn(async () => undefined),
    browserTakeoverAnswer: vi.fn(async () => undefined),
    browserClearData: vi.fn(async () => undefined)
  }
  ;(window as any).nisso = new Proxy(api, { get: (t, k: string) => t[k] ?? (k.startsWith('on') ? () => () => undefined : async () => []) })
  return render(<BrowserTab profile="sage" sessionKey="nisso:s1" />)
}

beforeEach(() => {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
})
afterEach(cleanup)

describe('BrowserTab', () => {
  it('off: the switch and the empty card turn it on', async () => {
    mount({ ...base, enabled: false, tabs: [] })
    expect(await screen.findByText('The browser is off')).toBeTruthy()
    fireEvent.click(screen.getByText('Turn on the browser'))
    expect(api.browserSetEnabled).toHaveBeenCalledWith('sage', true)
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
  })

  it('idle: no page, the view is detached', async () => {
    mount({ ...base, tabs: [] })
    expect(await screen.findByText('No open page')).toBeTruthy()
    expect(api.browserAttach).toHaveBeenCalledWith('sage', null)
  })

  it('watch: tab, address and Watching; Take over holds', async () => {
    mount(base)
    expect(await screen.findByText('Watching')).toBeTruthy()
    expect(screen.getByText('ads.google.com')).toBeTruthy()
    expect(screen.getByText('/aw/campaigns?ocid=1')).toBeTruthy()
    fireEvent.click(screen.getByText('Take over'))
    expect(api.browserHold).toHaveBeenCalledWith('sage', true)
    expect(api.browserFreeze).toHaveBeenLastCalledWith('sage', false)
  })

  it('ask: the card freezes the view; Skip answers', async () => {
    const takeover = { id: 'tk_1', profile: 'sage', kind: 'sign_in' as const, instruction: 'Sign in to the Meta Business account.', createdAt: 0, expiresAt: Date.now() + 28 * 60_000, status: 'pending' as const }
    mount({ ...base, takeover })
    expect(await screen.findByText('Needs you')).toBeTruthy()
    expect(screen.getByText(/asks you to take over/)).toBeTruthy()
    expect(screen.getByText('waits 28 more minutes')).toBeTruthy()
    expect(api.browserFreeze).toHaveBeenLastCalledWith('sage', true)
    fireEvent.click(screen.getByText('Skip'))
    expect(api.browserTakeoverAnswer).toHaveBeenCalledWith('tk_1', 'skipped')
  })

  it('control: countdown, Enter the code types into the page, Hand back releases', async () => {
    mount({ ...base, control: 'user-explicit', holdEndsAt: Date.now() + 252_000 })
    expect(await screen.findByText("You're driving")).toBeTruthy()
    expect(screen.getByText(/does not click or type/)).toBeTruthy()
    fireEvent.click(screen.getByText('Type a code…'))
    const input = screen.getByLabelText('Password or code') as HTMLInputElement
    expect(input.type).toBe('password')
    fireEvent.change(input, { target: { value: '123456' } })
    fireEvent.click(screen.getByText('Type'))
    expect(api.browserTypeText).toHaveBeenCalledWith('sage', '123456')
    await act(async () => undefined)
    fireEvent.click(screen.getByText('Hand back'))
    expect(api.browserHold).toHaveBeenCalledWith('sage', false)
  })

  it('menu: opening it freezes the view; follows pushed state', async () => {
    mount(base)
    await screen.findByText('Watching')
    fireEvent.click(screen.getByLabelText('Browser menu'))
    expect(screen.getByText('Delete profile…')).toBeTruthy()
    expect(api.browserFreeze).toHaveBeenLastCalledWith('sage', true)
    act(() => push?.({ ...base, tabs: [TAB, { ...TAB, id: 'T2', title: 'Ads manager', active: false }] }))
    expect(screen.getAllByRole('tab')).toHaveLength(2)
  })

  it('another profile’s push is ignored', async () => {
    mount(base)
    await screen.findByText('Watching')
    act(() => push?.({ ...base, profile: 'mira', enabled: false }))
    expect(screen.getByText('Watching')).toBeTruthy()
  })
})

describe('model', () => {
  it('texts', () => {
    expect(statusBar({ ...base, takeover: { id: 'x', profile: 'sage', kind: 'sign_in', instruction: '', createdAt: 0, expiresAt: 1, status: 'pending' } }, 'Nisso').text).toBe('Nisso stopped: sign-in needed')
    expect(statusBar({ ...base, control: 'user-implicit' }, 'Nisso').pill).toBe("You're driving")
    expect(splitUrl('https://business.facebook.com/login/?next=%2Fsettings')).toEqual({ host: 'business.facebook.com', rest: '/login/?next=%2Fsettings', secure: true })
    expect(clock(252_000)).toBe('4:12')
    expect(waitsFor(28 * 60_000, 0)).toBe('waits 28 more minutes')
    expect(tileLetter(TAB)).toBe('G')
  })
})
