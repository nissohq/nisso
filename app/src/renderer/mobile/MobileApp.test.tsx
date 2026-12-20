import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import type { InboxItem } from '../../shared/inbox'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { createBridgeClient } from '../../shared/bridge/client'
import { peekFirstMessage } from './firstMessage'
import { MobileApp, type Bridge } from './MobileApp'

const now = Math.floor(Date.now() / 1000)
const todo = (k: string): InboxItem => ({ key: k, kind: 'approval', title: k, who: 'a', board: 'main', taskId: k, at: now - 60 })

function setup(opts: { paired?: boolean; server?: 'up' | 'down'; auth?: 'signed-in' | 'signed-out'; items?: InboxItem[]; initialLink?: 'up' | 'down' } = {}) {
  let linkCb: (s: 'up' | 'down') => void = () => {}
  const api = {
    getConn: vi.fn(async () => ({ server: opts.server ?? 'up', auth: opts.auth ?? 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => opts.items ?? []),
    onInbox: vi.fn(() => () => {}),
    restartServer: vi.fn(async () => {})
  } as unknown as NissoApi
  window.nisso = api
  const bridge = {
    api,
    pair: vi.fn(async () => {}),
    paired: vi.fn(() => opts.paired ?? true),
    setVisible: vi.fn(),
    onLink: vi.fn((cb: (s: 'up' | 'down') => void) => {
      linkCb = cb
      cb(opts.initialLink ?? 'up')
      return () => {}
    })
  } as unknown as Bridge
  return { api, bridge, link: (s: 'up' | 'down') => act(() => linkCb(s)) }
}

beforeEach(() => {
  window.location.hash = ''
})

describe('MobileApp', () => {
  it('shows the pairing screen when unpaired and the tabs after pairing', async () => {
    const { bridge } = setup({ paired: false })
    render(<MobileApp bridge={bridge} />)
    expect(screen.getByRole('button', { name: 'Pair' })).toBeInTheDocument()
    expect(screen.getByText(/Add it to your Home Screen/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'abcd-2345' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(bridge.pair).toHaveBeenCalledWith('ABCD2345', 'iPhone')
    expect(await screen.findByRole('button', { name: 'New conversation' })).toBeInTheDocument()
  })

  it('shows the pairing error', async () => {
    const { bridge } = setup({ paired: false })
    ;(bridge.pair as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Wrong code'))
    render(<MobileApp bridge={bridge} />)
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'ABCD2345' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong code')
  })

  it('the embedded document route shows the writing surface alone, without the tab bar or the header', async () => {
    const { api, bridge } = setup()
    Object.assign(api, {
      docOpen: vi.fn(async (path: string) => ({ path, text: '# Plan\n\nText\n', hash: 'h1', mtime: 1 })),
      docWrite: vi.fn(),
      docVersions: vi.fn(async () => []),
      docWatch: vi.fn(async () => {}),
      docUnwatch: vi.fn(async () => {}),
      docImage: vi.fn(async () => null),
      onDocChanged: () => () => {},
      onDocPresence: () => () => {},
      bots: vi.fn(async () => []),
      botProfiles: vi.fn(async () => [])
    })
    window.location.hash = '#/doc-embed/' + encodeURIComponent('/h/Documents/Nisso/Señor plan.md')
    render(<MobileApp bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Plan'))
    expect(api.docOpen).toHaveBeenCalledWith('/h/Documents/Nisso/Señor plan.md')
    expect(document.querySelector('.m-tab-label, .m-bar, .m-doc-tools, .m-banner')).toBeNull()
  })

  it('renders the four places, the new conversation button and a badge of 2', async () => {
    const { bridge } = setup({ items: [todo('a'), todo('b')] })
    render(<MobileApp bridge={bridge} />)
    for (const l of ['Home', 'Needs you', 'Team', 'Tools']) expect(screen.getByText(l, { selector: '.m-tab-label' })).toBeInTheDocument()
    expect(await screen.findByLabelText('2 pending')).toHaveTextContent('2')
  })

  it('+ starts with the primary bot', async () => {
    const { api, bridge } = setup()
    Object.assign(api, { getAppPrefs: vi.fn(async () => ({ primaryBot: 'sage' })) })
    render(<MobileApp bridge={bridge} />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    await waitFor(() => expect(window.location.hash).toBe('#/chat/sage/new'))
  })

  it('+ opens a new conversation, which hides the bottom bar; placeholders show for the team', async () => {
    const { bridge } = setup()
    render(<MobileApp bridge={bridge} />)
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull())
    expect(window.location.hash).toBe('#/chat/default/new')
    act(() => window.history.back())
    fireEvent.click(await screen.findByRole('button', { name: 'Team' }))
    expect(await screen.findByText('This section arrives on the phone with the next update.')).toBeInTheDocument()
  })

  it('link down shows the Mac banner after 1.5 s of continuous down', () => {
    vi.useFakeTimers()
    try {
      const { bridge, link } = setup()
      render(<MobileApp bridge={bridge} />)
      link('down')
      act(() => void vi.advanceTimersByTime(1499))
      expect(screen.queryByText("Can't reach the Mac")).toBeNull()
      act(() => void vi.advanceTimersByTime(1))
      expect(screen.getByText("Can't reach the Mac")).toBeInTheDocument()
      link('up')
      expect(screen.queryByText("Can't reach the Mac")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a link that never comes up shows the banner (no transition needed)', () => {
    vi.useFakeTimers()
    try {
      const { bridge } = setup({ initialLink: 'down' })
      render(<MobileApp bridge={bridge} />)
      expect(screen.queryByText("Can't reach the Mac")).toBeNull()
      act(() => void vi.advanceTimersByTime(1500))
      expect(screen.getByText("Can't reach the Mac")).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a short down at startup does not flash the banner', () => {
    vi.useFakeTimers()
    try {
      const { bridge, link } = setup({ initialLink: 'down' })
      render(<MobileApp bridge={bridge} />)
      act(() => void vi.advanceTimersByTime(800))
      link('up')
      act(() => void vi.advanceTimersByTime(5000))
      expect(screen.queryByText("Can't reach the Mac")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cold start on a chat route: chatOpen is called once after the link comes up', async () => {
    window.location.hash = '#/chat/default/s1'
    const { bridge, api, link } = setup({ initialLink: 'down' })
    const chatOpen = vi.fn()
    ;(api as unknown as { chatOpen: unknown }).chatOpen = chatOpen
    function Body() {
      useEffect(() => {
        chatOpen('s1')
      }, [])
      return <div data-testid="chat-body" />
    }
    render(<MobileApp bridge={bridge} screens={{ chat: () => <Body /> }} />)
    expect(screen.getByText('Connecting…')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-body')).toBeNull()
    link('up')
    expect(await screen.findByTestId('chat-body')).toBeInTheDocument()
    expect(chatOpen).toHaveBeenCalledTimes(1)
    link('down')
    link('up')
    expect(chatOpen).toHaveBeenCalledTimes(1)
  })

  it('server down shows the engine banner and restarts', async () => {
    const { bridge, api } = setup({ server: 'down' })
    render(<MobileApp bridge={bridge} />)
    expect(await screen.findByText('The engine is not running on the Mac')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Restart' })))
    expect(api.restartServer).toHaveBeenCalled()
  })

  it('signed-out conn shows the signed-out banner line', async () => {
    const { bridge } = setup({ auth: 'signed-out' })
    render(<MobileApp bridge={bridge} />)
    expect(await screen.findByText('Nisso is signed out. Sign in on the Mac.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull()
  })

  it('nav.openSession goes to the chat route', () => {
    const { bridge } = setup()
    let nav!: ReturnType<typeof useNav>
    function Probe() {
      nav = useNav()
      return null
    }
    render(<MobileApp bridge={bridge} screens={{ home: () => <Probe /> }} />)
    act(() => nav.openSession('s1', 'default'))
    expect(window.location.hash).toBe('#/chat/default/s1')
  })

  it('bumps the resume key on every down -> up, not on visibilitychange', () => {
    const { bridge, link } = setup()
    const keys: number[] = []
    window.location.hash = '#/chat'
    render(<MobileApp bridge={bridge} screens={{ chat: (_r, k) => (keys.push(k), null) }} />)
    expect(keys.at(-1)).toBe(0)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(keys.at(-1)).toBe(0)
    link('down')
    link('up')
    expect(keys.at(-1)).toBe(1)
    link('up')
    expect(keys.at(-1)).toBe(1)
    link('down')
    link('up')
    expect(keys.at(-1)).toBe(2)
  })

  it('a socket drop and reconnect while visible remounts the chat screen (real bridge client)', () => {
    vi.useFakeTimers()
    try {
      const sockets: FakeSocket[] = []
      class FakeSocket {
        readyState = 0
        sent: string[] = []
        onopen: (() => void) | null = null
        onmessage: ((e: { data: string }) => void) | null = null
        onclose: ((e: { code: number }) => void) | null = null
        onerror: (() => void) | null = null
        constructor() {
          sockets.push(this)
        }
        send(d: string) {
          this.sent.push(d)
        }
        close() {
          this.readyState = 3
        }
      }
      const ready = (s: FakeSocket) =>
        act(() => {
          s.readyState = 1
          s.onopen?.()
          s.onmessage?.({ data: JSON.stringify({ type: 'ready' }) })
        })
      setup()
      const store = new Map([['nisso.mobile.token', 'tok']])
      const client = createBridgeClient({
        base: 'https://mac.ts.net:8443',
        storage: { getItem: (k: string) => store.get(k) ?? null, setItem: () => {}, removeItem: () => {} } as unknown as Storage,
        fetch: vi.fn() as unknown as typeof fetch,
        WebSocket: FakeSocket as unknown as typeof WebSocket,
        client: { openExternal: async () => {}, copyText: async () => {} },
        onUnauthorized: () => {}
      })
      client.setVisible(true)
      const mounts: number[] = []
      function Probe({ k }: { k: number }) {
        useEffect(() => void mounts.push(k), [])
        return null
      }
      window.location.hash = '#/chat/default/s1'
      render(<MobileApp bridge={client} screens={{ chat: (_r, k) => <Probe key={k} k={k} /> }} />)
      ready(sockets[0])
      expect(mounts).toEqual([0])
      act(() => {
        sockets[0].readyState = 3
        sockets[0].onclose?.({ code: 1006 })
      })
      act(() => void vi.advanceTimersByTime(500))
      expect(sockets).toHaveLength(2)
      ready(sockets[1])
      expect(mounts).toEqual([0, 1])
      expect(JSON.parse(sockets[1].sent[0])).toEqual({ type: 'hello', token: 'tok', visible: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('connecting on a deep link can be left', async () => {
    window.location.hash = '#/chat/default/s1'
    window.history.replaceState(null, '')
    const { bridge } = setup({ initialLink: 'down' })
    render(<MobileApp bridge={bridge} />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(window.location.hash).toBe('#/home'))
  })

  it('a message started on Home waits for its conversation, and no later one gets it', async () => {
    const { bridge } = setup()
    let nav!: ReturnType<typeof useNav>
    function Probe() {
      nav = useNav()
      return null
    }
    render(<MobileApp bridge={bridge} screens={{ home: () => <Probe />, chat: () => null }} />)
    act(() => nav.openSession('', 'nim', 'write it', true, { model: 'm1' }))
    expect(window.location.hash).toBe('#/chat/nim/new')
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull())
    expect(peekFirstMessage('nim')).toEqual({ profile: 'nim', text: 'write it', send: true, start: { model: 'm1' } })
    expect(peekFirstMessage('default')).toBeNull()
    act(() => window.history.back())
    await screen.findByRole('navigation', { name: 'Main navigation' })
    expect(peekFirstMessage('nim')).toBeNull()
  })

  describe('deeper routes', () => {
    function probes() {
      const r = {} as { nav: ReturnType<typeof useNav>; host: ReturnType<typeof usePaneHost> }
      function Probe() {
        r.nav = useNav()
        r.host = usePaneHost()
        return null
      }
      return { r, screens: { home: () => <Probe /> } }
    }

    it('nav.navigate(cron) goes to #/more/cron', () => {
      const { bridge } = setup()
      const { r, screens } = probes()
      render(<MobileApp bridge={bridge} screens={screens} />)
      act(() => r.nav.navigate('cron'))
      expect(window.location.hash).toBe('#/more/cron')
      act(() => r.nav.navigate('settings'))
      expect(window.location.hash).toBe('#/more/settings')
      act(() => r.nav.openBot('a b'))
      expect(window.location.hash).toBe('#/bots/a%20b')
    })

    it('nav.openFile opens a sheet titled with the base name', () => {
      const { bridge } = setup()
      const { r, screens } = probes()
      render(<MobileApp bridge={bridge} screens={screens} />)
      act(() => r.nav.openFile('/a/b.md'))
      expect(screen.getByText('b.md', { selector: '.m-sheet-title' })).toBeInTheDocument()
    })

    it('host.open: url opens a sheet, item goes to the inbox route', () => {
      const { bridge } = setup()
      const { r, screens } = probes()
      render(<MobileApp bridge={bridge} screens={screens} />)
      act(() => r.host.open({ kind: 'url', url: 'https://example.com', title: 'Example' }))
      expect(screen.getByText('Example', { selector: '.m-sheet-title' })).toBeInTheDocument()
      act(() => r.host.open({ kind: 'item', itemKey: 'k', title: 'k' }))
      expect(window.location.hash).toBe('#/inbox/k')
    })

    it('#/more shows the tools and tapping one sets the hash', async () => {
      const { bridge } = setup()
      window.location.hash = '#/more'
      render(<MobileApp bridge={bridge} />)
      for (const l of ['Tasks', 'Scheduled jobs', 'Documents', 'Settings']) {
        expect(screen.getByRole('button', { name: l })).toBeInTheDocument()
      }
      fireEvent.click(screen.getByRole('button', { name: 'Scheduled jobs' }))
      expect(window.location.hash).toBe('#/more/cron')
      expect(await screen.findByText('This section arrives on the phone with the next update.')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      // The section was pushed from #/more, so the in-app back pops it (as the iOS back does).
      await waitFor(() => expect(window.location.hash).toBe('#/more'))
      act(() => window.history.forward())
      await waitFor(() => expect(window.location.hash).toBe('#/more/cron'))
    })
  })

  it('the app badge follows the todo count', async () => {
    const set = vi.fn(async () => {})
    const clear = vi.fn(async () => {})
    Object.assign(navigator, { setAppBadge: set, clearAppBadge: clear })
    const { api, bridge } = setup({ items: [todo('a'), todo('b')] })
    let push: (i: InboxItem[]) => void = () => {}
    ;(api.onInbox as ReturnType<typeof vi.fn>).mockImplementation((cb: (i: InboxItem[]) => void) => {
      push = cb
      return () => {}
    })
    render(<MobileApp bridge={bridge} />)
    await waitFor(() => expect(set).toHaveBeenCalledWith(2))
    act(() => push([]))
    await waitFor(() => expect(clear).toHaveBeenCalled())
    delete (navigator as unknown as Record<string, unknown>).setAppBadge
    delete (navigator as unknown as Record<string, unknown>).clearAppBadge
  })
})

describe('MobileApp re-pair', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete (navigator as unknown as Record<string, unknown>).serviceWorker
  })

  it('re-announces the phone\'s push subscription to the Mac after a successful pairing', async () => {
    const sub = { toJSON: () => ({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }) }
    const ready = Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => sub) } })
    Object.defineProperty(navigator, 'serviceWorker', { value: { ready }, configurable: true })
    vi.stubGlobal('Notification', { permission: 'granted' })
    const { bridge } = setup({ paired: false })
    const pushSubscribe = vi.fn(async () => {})
    ;(bridge as unknown as { pushSubscribe: typeof pushSubscribe }).pushSubscribe = pushSubscribe
    render(<MobileApp bridge={bridge} />)
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'abcd-2345' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    await waitFor(() => expect(pushSubscribe).toHaveBeenCalledWith({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }))
  })

  it('a failed pairing does not resync', async () => {
    const getSubscription = vi.fn(async () => null)
    Object.defineProperty(navigator, 'serviceWorker', { value: { ready: Promise.resolve({ pushManager: { getSubscription } }) }, configurable: true })
    vi.stubGlobal('Notification', { permission: 'granted' })
    const { bridge } = setup({ paired: false })
    ;(bridge.pair as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Wrong code'))
    render(<MobileApp bridge={bridge} />)
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'abcd-2345' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(getSubscription).not.toHaveBeenCalled()
  })
})
