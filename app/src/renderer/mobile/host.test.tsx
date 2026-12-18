import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AppToPage, PageToApp } from '../../shared/bridge/host'
import type { NissoApi } from '../../shared/ipc'
import { createBridgeClient } from '../../shared/bridge/client'
import { onFlush } from './flush'
import { followHost, hostPort, sayReady, type HostPort } from './host'
import { createHostAuth } from './host-auth'
import { keepDrafts } from './drafts'
import { MobileApp, type Bridge } from './MobileApp'
import { useKeyboardInset } from './keyboard'
import { pushRoute } from './routes'
import { mobileScreens } from './screens'
import { SettingsScreen } from './SettingsScreen'

const w = window as unknown as { __NISSO_HOST__?: unknown; __NISSO_MOBILE__?: unknown; ReactNativeWebView?: { postMessage(s: string): void } }
let told: PageToApp[]
/** As the app does it: an event that no window has sent. */
const say = (m: AppToPage | string, init: MessageEventInit = {}): void =>
  void window.dispatchEvent(new MessageEvent('message', { data: typeof m === 'string' ? m : JSON.stringify(m), ...init }))
const ofType = <T extends PageToApp['type']>(type: T) => told.filter((m): m is Extract<PageToApp, { type: T }> => m.type === type)
const at = (hash: string) => waitFor(() => expect(window.location.hash).toBe(hash))
let ends: (() => void)[]

beforeEach(() => {
  told = []
  ends = []
  w.__NISSO_HOST__ = 1
  w.__NISSO_MOBILE__ = true
  w.ReactNativeWebView = { postMessage: (s) => void told.push(JSON.parse(s)) }
  window.history.replaceState(null, '', '#/bots')
  window.scrollTo = vi.fn() as never
})
afterEach(() => {
  for (const end of ends) end()
  delete w.__NISSO_HOST__
  delete w.__NISSO_MOBILE__
  delete w.ReactNativeWebView
  window.history.replaceState(null, '', '#')
})
function follow(): HostPort {
  const host = hostPort()!
  ends.push(followHost(host))
  return host
}

describe('the app around the page', () => {
  it('is there only where it says so', () => {
    expect(hostPort()).not.toBeNull()
    for (const v of [undefined, '1', true, 2]) {
      w.__NISSO_HOST__ = v
      expect(hostPort(), String(v)).toBeNull()
    }
  })

  it('hears the app, not another window, nor what is no message', () => {
    const heard: AppToPage[] = []
    ends.push(hostPort()!.on((m) => heard.push(m)))
    say({ type: 'flush' }, { source: window })
    say({ type: 'flush' }, { origin: 'https://evil.example' })
    for (const bad of ['{', 'null', '1', '"flush"']) say(bad)
    expect(heard).toEqual([])
    say({ type: 'flush' })
    expect(heard).toEqual([{ type: 'flush' }])
  })

  it('says where the page is, and whether its own back leads from there', async () => {
    follow()
    act(() => pushRoute({ tab: 'bots', bot: 'kira' }))
    await waitFor(() => expect(ofType('route')).toEqual([{ type: 'route', url: '/#/bots/kira', back: true }]))
    window.location.hash = '#/more'
    await waitFor(() => expect(ofType('route').at(-1)).toEqual({ type: 'route', url: '/#/more', back: false }))
  })

  it('says it is there, and where; also after iOS loaded it anew with its history', () => {
    window.history.replaceState({ mFrom: '#/bots' }, '', '#/bots/kira')
    sayReady(hostPort()!)
    expect(told).toEqual([{ type: 'ready', url: '/#/bots/kira', back: true }])
  })

  it('goes where the app says, and back by the history when it came from there', async () => {
    follow()
    say({ type: 'go', url: '/#/more' })
    await at('#/more')
    pushRoute({ tab: 'more', section: 'cron' })
    await at('#/more/cron')
    const back = vi.spyOn(window.history, 'back')
    say({ type: 'go', url: '/#/more' })
    expect(back).toHaveBeenCalledOnce()
    await at('#/more')
    back.mockRestore()
  })

  it('goes nowhere but inside itself', () => {
    follow()
    for (const url of ['https://evil.example/#/home', 'javascript:alert(1)', '#/home', '/pair#code=ABCD-1234', 5 as unknown as string]) say({ type: 'go', url })
    expect(window.location.href).toMatch(/#\/bots$/)
  })

  it('a place that is come back to is where it was scrolled to; a new one begins at its top', async () => {
    const scrolled = vi.mocked(window.scrollTo)
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 5000 })
    follow()
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 640 })
    say({ type: 'go', url: '/#/more' })
    await waitFor(() => expect(scrolled).toHaveBeenLastCalledWith(0, 0))
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })
    say({ type: 'go', url: '/#/bots' })
    await waitFor(() => expect(scrolled).toHaveBeenLastCalledWith(0, 640))
    delete (document.documentElement as unknown as { scrollHeight?: number }).scrollHeight
  })

  it('answers flushed at once where nothing is being edited, else when all is saved', async () => {
    follow()
    say({ type: 'flush' })
    await waitFor(() => expect(ofType('flushed')).toHaveLength(1))
    let saved: () => void = () => {}
    ends.push(onFlush(() => new Promise<void>((r) => (saved = r))))
    ends.push(onFlush(() => Promise.reject(new Error('disk full'))))
    say({ type: 'flush' })
    await new Promise((r) => setTimeout(r, 20))
    expect(ofType('flushed')).toHaveLength(1)
    saved()
    await waitFor(() => expect(ofType('flushed')).toHaveLength(2))
  })
})

describe('what was typed', () => {
  const kept = () => {
    const m = new Map<string, string>()
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
  }
  function Field({ name = 'composer-input' }: { name?: string }) {
    return <textarea className={name} aria-label={name} defaultValue="" />
  }
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('is there again after the page was loaded anew at the same place', async () => {
    const store = kept()
    const end = keepDrafts(store)
    const first = render(<Field />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half a thought' } })
    vi.advanceTimersByTime(1000)
    end()
    first.unmount()

    ends.push(keepDrafts(store))
    render(<Field />)
    await act(async () => vi.advanceTimersByTime(1000))
    expect(screen.getByRole('textbox')).toHaveValue('half a thought')
  })

  it('that was sent does not come back, nor at another place, nor over something newer', async () => {
    const store = kept()
    const end = keepDrafts(store)
    const first = render(<Field />)
    const type = (value: string) => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value } })
      vi.advanceTimersByTime(1000)
    }
    type('sent')
    type('')
    end()
    first.unmount()
    const endAgain = keepDrafts(store)
    const second = render(<Field />)
    await act(async () => vi.advanceTimersByTime(1000))
    expect(screen.getByRole('textbox')).toHaveValue('')
    type('for Kira')
    endAgain()
    second.unmount()

    window.history.replaceState(null, '', '#/bots/other')
    ends.push(keepDrafts(store))
    render(<Field />)
    await act(async () => vi.advanceTimersByTime(5000))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })
})

describe('the page inside the app', () => {
  function bridge(paired = true): Bridge {
    const api = {
      getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
      onConn: vi.fn(() => () => {}),
      inbox: vi.fn(async () => []),
      onInbox: vi.fn(() => () => {}),
      getAppPrefs: vi.fn(async () => ({ primaryBot: 'sage', hiddenBots: [] })),
      bots: vi.fn(async () => [])
    } as unknown as NissoApi
    window.nisso = api
    return { api, paired: () => paired, setVisible() {}, onLink: (cb: (s: 'up') => void) => (cb('up'), () => {}) } as unknown as Bridge
  }

  it('has no bottom bar', () => {
    const { unmount } = render(<MobileApp bridge={bridge()} />)
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull()
    unmount()
    delete w.__NISSO_HOST__
    render(<MobileApp bridge={bridge()} />)
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument()
  })

  it('ends at the keyboard already: no inset of its own', () => {
    const vv = Object.assign(new EventTarget(), { height: window.innerHeight - 300 })
    vi.stubGlobal('visualViewport', vv)
    const Page = () => (useKeyboardInset(), null)
    const kb = () => document.documentElement.style.getPropertyValue('--kb')
    const { unmount } = render(<Page />)
    expect(kb()).toBe('')
    unmount()
    delete w.__NISSO_HOST__
    render(<Page />)
    expect(kb()).toBe('300px')
    vi.unstubAllGlobals()
  })

  it('never asks to pair: that is the app’s', () => {
    render(<MobileApp bridge={bridge(false)} />)
    expect(screen.queryByRole('button', { name: 'Pair' })).toBeNull()
  })

  it('"This phone" is the app’s own screen: no notifications and no unpairing here', () => {
    window.nisso = {} as NissoApi
    const { unmount } = render(<SettingsScreen />)
    fireEvent.click(screen.getByRole('button', { name: 'This phone' }))
    expect(told).toEqual([{ type: 'settings' }])
    expect(window.location.hash).toBe('#/bots')
    unmount()
    render(<SettingsScreen path={['this-phone']} />)
    expect(screen.queryByRole('heading', { name: 'Notifications' })).toBeNull()
    expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument()
  })

  it('the name of the machine on Home opens the app’s choice', async () => {
    window.history.replaceState(null, '', '#/home')
    const b = bridge()
    const { unmount } = render(<MobileApp bridge={b} screens={mobileScreens} />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: /^Nisso, / }))
    expect(told).toContainEqual({ type: 'machines' })
    unmount()
    delete w.__NISSO_HOST__
    render(<MobileApp bridge={b} screens={mobileScreens} />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: /^Nisso, / })).toBeNull()
  })

  it('all conversations are a tab there: no way back, but one to a new conversation', async () => {
    window.history.replaceState(null, '', '#/chat')
    render(<MobileApp bridge={bridge()} screens={mobileScreens} />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    await at('#/chat/sage/new')
  })

  it('every way to the machine goes with the session of the app', async () => {
    const asked: { url: string; auth: string | null }[] = []
    const sent: string[] = []
    class WS {
      readyState = 1
      onopen: (() => void) | null = null
      constructor() {
        queueMicrotask(() => this.onopen?.())
      }
      send = (s: string) => void sent.push(s)
      close() {}
    }
    const host = hostPort()!
    const client = createBridgeClient({
      base: 'https://mac.example',
      storage: null,
      auth: createHostAuth(host),
      client: { openExternal: async () => {}, copyText: async () => {}, readFile: (f) => ({ name: f.name, size: f.size, slice: async (a, b) => new Uint8Array(b - a) }) },
      WebSocket: WS as unknown as typeof WebSocket,
      fetch: (async (url: string, init: RequestInit) => {
        asked.push({ url, auth: new Headers(init.headers).get('Authorization') })
        const body = /upload$/.test(url) ? { id: 'a'.repeat(32), at: 0 } : /upload\//.test(url) ? { at: 3, path: '/staged/a.txt' } : { ok: true, value: null }
        return { ok: true, status: 200, json: async () => body } as Response
      }) as unknown as typeof fetch,
      onUnauthorized: () => {}
    })
    const calls = Promise.all([client.api.inbox(), client.api.chatImage('/a.png'), client.api.chatUploadFile(new File(['abc'], 'a.txt'), 'default', { onProgress: () => {}, onStop: () => {} })])
    client.setVisible(true)
    expect(ofType('token')).toHaveLength(1)
    say({ type: 'token', id: ofType('token')[0].id, token: 'from-the-app' })
    await calls
    expect(asked.length).toBeGreaterThanOrEqual(4)
    expect(new Set(asked.map((a) => a.auth))).toEqual(new Set(['Bearer from-the-app']))
    expect(sent.map((s) => JSON.parse(s))).toContainEqual({ type: 'hello', token: 'from-the-app', visible: true })
  })
})
