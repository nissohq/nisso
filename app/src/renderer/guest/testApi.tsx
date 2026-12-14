import { act, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { remoteBot, remoteSession, type ConnectionView, type OwnMcpView, type ToolQuestion } from '../../shared/sharing-guest'
import type { GuestBot } from '../../shared/sharing-protocol'
import { mockChatApi } from '../chat/testApi'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'

// Test-only helper: a `window.nisso` with a host that lent a bot.

export const CONN = '0123456789abcdef'
export const SHARE = 'aaaa000000000001'
export const BOT = remoteBot(CONN, SHARE)
export const S1 = remoteSession(CONN, 's1')
export const S2 = remoteSession(CONN, 's2')

export const lent = (o: Partial<GuestBot> = {}, rules: Partial<GuestBot['rules']> = {}): GuestBot => ({
  share: SHARE, name: 'Researcher', description: '', avatar: null, state: 'ready', dailyLimit: 50, remaining: 38, ...o,
  rules: { memory: 'shared', folder: { name: 'common', write: true }, terminal: false, webSearch: true, mcp: ['Calendar'], guestMcp: false, ...rules }
})
export const connected = (o: Partial<ConnectionView> = {}): ConnectionView => ({
  id: CONN, url: 'https://x.ts.net', state: 'live', hostName: 'Oscar', guestName: 'Anna', number: null, expiresAt: null, bots: [lent()], lastSeenAt: Date.now(), ...o
})

/** What screen 16 is given when nothing else is said. */
export const ownMcp = (o: Partial<OwnMcpView> = {}): OwnMcpView => ({ connection: CONN, allowed: true, servers: [], refused: [], ...o })

export const question = (o: Partial<ToolQuestion> = {}): ToolQuestion => ({
  id: 'q1', bot: BOT, session: S1, botName: 'Researcher', hostName: 'Oscar', server: 'gmail', tool: 'search', args: { query: 'invoice' }, readOnly: false, ...o
})

export function mockGuest(list: ConnectionView[] = [connected()], open: Parameters<typeof mockChatApi>[0] = {}) {
  const m = mockChatApi(open)
  const subs = new Set<(l: ConnectionView[]) => void>()
  const asks = new Set<(q: ToolQuestion) => void>()
  const dones = new Set<(id: string) => void>()
  const mcps = new Set<() => void>()
  const on = <T,>(set: Set<T>) => vi.fn((cb: T) => {
    set.add(cb)
    return () => void set.delete(cb)
  })
  const guest = {
    guestConnections: vi.fn(async () => list),
    guestJoin: vi.fn(async (_invite: string) => connected({ state: 'joining', number: '482913', hostName: null, bots: [] })),
    guestRetry: vi.fn(async () => {}),
    guestForget: vi.fn(async () => {}),
    guestDownload: vi.fn(async (): Promise<string | null> => '/x/y.pdf'),
    onGuestChanged: vi.fn((cb: (l: ConnectionView[]) => void) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    }),
    sessions: vi.fn(async () => [] as unknown[]),
    botAvatar: vi.fn(async () => null),
    bots: vi.fn(async () => []),
    mediaUrl: vi.fn((p: string) => `nisso-media://${p}`),
    guestOwnMcp: vi.fn(async (_c: string) => ownMcp()),
    guestLendMcp: vi.fn(async (_c: string, _s: string, _on: boolean) => ownMcp()),
    guestForgetAlways: vi.fn(async (_c: string, _s: string, _t: string) => ownMcp()),
    guestAnswerTool: vi.fn(async (_id: string, _a: string) => {}),
    onGuestToolAsk: on(asks),
    onGuestToolDone: on(dones),
    onGuestMcpChanged: on(mcps)
  }
  Object.assign(window.nisso, guest)
  return {
    ...m,
    api: { ...m.api, ...guest },
    changed: (l: ConnectionView[]) => act(() => subs.forEach((cb) => cb(l))),
    ask: (q: ToolQuestion) => act(() => asks.forEach((cb) => cb(q))),
    done: (id: string) => act(() => dones.forEach((cb) => cb(id))),
    mcpChanged: () => act(() => mcps.forEach((cb) => cb()))
  }
}

export function show(ui: ReactNode) {
  const nav = { route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() } satisfies Nav
  const pane = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null } as unknown as PaneHost
  const wrap = (x: ReactNode) => (
    <PaneHostProvider value={pane}>
      <NavProvider value={nav}>{x}</NavProvider>
    </PaneHostProvider>
  )
  const r = render(wrap(ui))
  return { ...r, nav, pane, again: (x: ReactNode) => r.rerender(wrap(x)) }
}
